/**
 * Test agents for the Think agentic loop.
 *
 * Uses a mock LanguageModelV3 that works in the Workers runtime
 * without needing a real LLM provider.
 */

import type { LanguageModel, ModelMessage, ToolSet, UIMessage } from "ai";
import { tool } from "ai";
import { z } from "zod";
import type { Session } from "../../think";
import type { ContextConfig } from "agents/context";
import type { ObservabilityEvent } from "agents/observability";
import type { ChatResponseResult, SaveMessagesResult } from "agents/chat";
import { Think } from "../../think";
import type {
  ChatErrorClassification,
  ChatErrorContext,
  StreamCallback,
  ToolCallContext,
  ToolCallDecision,
  ToolCallResultContext,
  StepContext,
  PrepareStepContext,
  StepConfig,
  TurnConfig,
  TurnContext
} from "../../think";

type TestChatResult = {
  events: string[];
  done: boolean;
  error?: string;
  interruptedCalls: number;
};

class TestCollectingCallback implements StreamCallback {
  events: string[] = [];
  doneCalled = false;
  errorMessage?: string;
  interruptedCalls = 0;
  onStart(): void {}
  onEvent(json: string): void {
    this.events.push(json);
  }
  onDone(): void {
    this.doneCalled = true;
  }
  onError(error: string): void {
    this.errorMessage = error;
  }
  onInterrupted(): void {
    this.interruptedCalls++;
  }
}

// ── Mock LanguageModel ──────────────────────────────────────────────

// AI SDK v3 LanguageModel spec helpers. See
// node_modules/@ai-sdk/provider/dist/index.d.ts (LanguageModelV3*).
const v3FinishReason = (unified: "stop" | "tool-calls") => ({
  unified,
  raw: undefined
});
const v3Usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens: {
    total: inputTokens,
    noCache: inputTokens,
    cacheRead: 0,
    cacheWrite: 0
  },
  outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 }
});

let callCount = 0;

function createMockModel(): LanguageModel {
  callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream() {
      callCount++;
      const currentCall = callCount;

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({
            type: "text-start",
            id: `text-${currentCall}`
          });
          controller.enqueue({
            type: "text-delta",
            id: `text-${currentCall}`,
            delta: `Response ${currentCall}`
          });
          controller.enqueue({
            type: "text-end",
            id: `text-${currentCall}`
          });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(10, 5)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createMockToolModel(
  onCall?: (options: unknown) => void,
  callToolEachTurn = false,
  /** Steps in a row that call the tool, each after the last one's result. */
  toolSteps = 1
): LanguageModel {
  let toolCallCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-tool-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      onCall?.(options);
      toolCallCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      const toolResults = messages.filter(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      ).length;
      const hasToolResult = toolResults > 0;
      const last = messages[messages.length - 1] as
        | { role?: unknown }
        | undefined;
      const callTool =
        toolSteps > 1
          ? toolResults < toolSteps
          : callToolEachTurn
            ? last?.role === "user"
            : !hasToolResult && toolCallCount === 1;
      // Each step's call has its own id: a repeated one is a replay.
      const id = toolSteps > 1 ? `tc${toolResults + 1}` : "tc1";

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          if (callTool) {
            controller.enqueue({
              type: "tool-input-start",
              id,
              toolName: "echo"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id,
              delta: JSON.stringify({ message: "ping" })
            });
            controller.enqueue({
              type: "tool-input-end",
              id
            });
            // v3 spec also requires an explicit `tool-call` chunk so the
            // streamText pipeline records a TypedToolCall on the StepResult.
            controller.enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: "echo",
              input: JSON.stringify({ message: "ping" })
            });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else {
            controller.enqueue({
              type: "text-start",
              id: "t2"
            });
            controller.enqueue({
              type: "text-delta",
              id: "t2",
              delta: "Tool said: pong"
            });
            controller.enqueue({
              type: "text-end",
              id: "t2"
            });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }

          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * A model that issues two sequential tool calls (steps 1 and 2) before
 * answering with text (step 3). Each tool-call step reports
 * `usage.inputTokens = 10`, so with a low `maxInputTokens` the proactive guard
 * trips before BOTH step 2 and step 3 — exercising the multi-fire splice /
 * re-baseline path (`_turnModelMessageBaseline`) that a single-fire run never
 * reaches. Keys its behavior off the model-call count (not prompt inspection)
 * so a mid-turn recompaction does not change which step it is on.
 */
const RESUME_ARMED_KEY = "test:resume-armed";
const RESUME_STEP_KEY = "test:resume-step";
const RESUME_RESET_KEY = "test:resume-reset";

function createTwoToolThenTextModel(
  onCall?: (options: unknown) => void,
  /** The step of each call, when the test keeps it across a reset. */
  stepOf?: () => number
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-two-tool-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      onCall?.(options);
      callCount++;
      const step = stepOf ? stepOf() : callCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          // A call the test resets the isolate in: it never answers.
          if (step < 0) return;
          if (step <= 2) {
            const id = `tc${step}`;
            controller.enqueue({
              type: "tool-input-start",
              id,
              toolName: "echo"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id,
              delta: JSON.stringify({ message: `ping-${step}` })
            });
            controller.enqueue({ type: "tool-input-end", id });
            controller.enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: "echo",
              input: JSON.stringify({ message: `ping-${step}` })
            });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-final" });
            controller.enqueue({
              type: "text-delta",
              id: "t-final",
              delta: "done after two tools"
            });
            controller.enqueue({ type: "text-end", id: "t-final" });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// ── Test agent: bare (no getModel override) ─────────────────────────

export class BareAssistantAgent extends Think {}

// ── Test agent: uses default loop with mock model ───────────────────

export class LoopTestAgent extends Think {
  getModel(): LanguageModel {
    return createMockModel();
  }

  getSystemPrompt(): string {
    return "You are a test assistant.";
  }

  override async getMessages(): Promise<UIMessage[]> {
    return this.messages;
  }
}

// ── Test agent: uses default loop with tools ────────────────────────

type ToolCallIdentity = {
  beforeToolCall: (string | null)[];
  execute: (string | null)[];
  executeChannel: (string | null)[];
  afterToolCall: (string | null)[];
  detached: (string | null)[];
  detachedChannel: (string | null)[];
  detachedNotice: string[];
  onChatResponse: string[];
};

export class LoopToolTestAgent extends Think {
  // Stored as JSON strings so the log can flow back over the DO RPC
  // boundary without tripping the type system on `unknown` payloads.
  private _beforeToolCallLog: Array<{
    toolName: string;
    inputJson: string;
  }> = [];
  private _afterToolCallLog: Array<{
    toolName: string;
    inputJson: string;
    outputJson: string;
    toolOutputJson: string;
    durationMs: number;
    toolExecutionMs: number;
  }> = [];

  getModel(): LanguageModel {
    return createMockToolModel(
      undefined,
      this._noticeFromLeftover,
      this._echoSteps
    );
  }

  private _echoSteps = 1;

  /** From now on a turn calls `echo` in its first two steps, then answers. */
  async echoTwiceForTest(): Promise<void> {
    this._echoSteps = 2;
  }

  getSystemPrompt(): string {
    return "You are a test assistant with tools.";
  }

  getTools(): ToolSet {
    return {
      echo: tool({
        description: "Echo a message back",
        inputSchema: z.object({ message: z.string() }),
        execute: async ({ message }: { message: string }) => {
          if (this._echoThrows === "object") throw { code: "OUT_OF_STOCK" };
          if (this._echoThrows) throw new TypeError("echo broke");
          this._toolCallIdentity.execute.push(
            this.activeTurn?.requestId ?? null
          );
          this._toolCallIdentity.executeChannel.push(
            this.activeChannel?.channelId ?? null
          );
          if (this._releaseLeftoverInNextTool) {
            this._releaseLeftoverInNextTool = false;
            await this.releaseDetachedToolWorkForTest();
          }
          let release!: () => void;
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          const done = released.then(async () => {
            this._toolCallIdentity.detached.push(
              this.activeTurn?.requestId ?? null
            );
            this._toolCallIdentity.detachedChannel.push(
              this.activeChannel?.channelId ?? null
            );
            if (!this._noticeFromLeftover) return;
            try {
              await this.deliverNotice("leftover notice");
              this._toolCallIdentity.detachedNotice.push("delivered");
            } catch (error) {
              this._toolCallIdentity.detachedNotice.push(
                error instanceof Error ? error.message : String(error)
              );
            }
          });
          this._releaseDetached.push({ release, done });
          if (this._echoSize !== undefined) return "x".repeat(this._echoSize);
          return `pong: ${message}`;
        }
      })
    };
  }

  private _toolCallIdentity: ToolCallIdentity = {
    beforeToolCall: [],
    execute: [],
    executeChannel: [],
    afterToolCall: [],
    detached: [],
    detachedChannel: [],
    detachedNotice: [],
    onChatResponse: []
  };

  override configureChannels() {
    return {
      voice: {
        kind: "voice" as const,
        ingress: { transport: "voice" as const }
      }
    };
  }

  override onChatResponse(result: ChatResponseResult): void {
    this._toolCallIdentity.onChatResponse.push(result.requestId);
  }

  private _releaseDetached: Array<{
    release: () => void;
    done: Promise<void>;
  }> = [];
  private _releaseLeftoverInNextTool = false;
  private _noticeFromLeftover = false;

  /** Run the continuations the tool left behind, after its turn ended. */
  async releaseDetachedToolWorkForTest(): Promise<void> {
    const pending = this._releaseDetached.splice(0);
    for (const { release } of pending) release();
    await Promise.all(pending.map(({ done }) => done));
  }

  /**
   * Run the work earlier turns' tools left behind from inside the next tool
   * call, while that later turn is active, and deliver a notice from it.
   */
  async releaseLeftoverInNextToolForTest(): Promise<void> {
    this._releaseLeftoverInNextTool = true;
    this._noticeFromLeftover = true;
  }

  async testChatOnChannel(
    message: string,
    channel: string
  ): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb, { channel });
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  private _echoSize: number | undefined;

  /**
   * A turn whose server tool returns `size` characters: how the turn ended,
   * what the reply's tool part holds, and what the model then said.
   */
  async largeToolResultTurnForTest(size: number): Promise<{
    done: boolean;
    error?: string;
    state?: string;
    stored: number;
    text: string;
  }> {
    this._echoSize = size;
    const cb = new TestCollectingCallback();
    await this.chat("go", cb);
    const reply = this.messages.at(-1);
    const part = reply?.parts.find((p) => p.type === "tool-echo") as
      | { state: string; output?: unknown }
      | undefined;
    return {
      done: cb.doneCalled,
      ...(cb.errorMessage !== undefined && {
        error: cb.errorMessage.slice(0, 200)
      }),
      state: part?.state,
      stored: typeof part?.output === "string" ? part.output.length : -1,
      text:
        reply?.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { text: string }).text)
          .join("") ?? ""
    };
  }

  async getToolCallIdentityForTest(): Promise<ToolCallIdentity> {
    return this._toolCallIdentity;
  }

  private _stepLog: Array<{
    finishReason: string;
    toolCallCount: number;
    toolResultCount: number;
  }> = [];

  override maxSteps = 3;

  private _echoThrows: boolean | "object" = false;

  /** From now on the `echo` tool throws: a `TypeError`, or a plain object. */
  async echoThrowsForTest(what: "error" | "object" = "error"): Promise<void> {
    this._echoThrows = what === "object" ? "object" : true;
  }

  /** What the hooks were handed beside the call itself, as plain data. */
  private _hookShapes: {
    before: Array<{
      type: unknown;
      stepNumber: unknown;
      messageRoles: string[];
      abortSignal: boolean;
    }>;
    after: Array<{
      stepNumber: unknown;
      messageRoles: string[];
      error: string | null;
    }>;
    steps: Array<{
      sources: boolean;
      files: boolean;
      warnings: boolean;
      providerMetadata: boolean;
      responseId: boolean;
    }>;
  } = { before: [], after: [], steps: [] };

  async hookShapesForTest() {
    return this._hookShapes;
  }

  override onStepEnd(ctx: StepContext): void {
    this._stepLog.push({
      finishReason: ctx.finishReason,
      toolCallCount: ctx.toolCalls.length,
      toolResultCount: ctx.toolResults.length
    });
    this._hookShapes.steps.push({
      sources: Array.isArray(ctx.sources),
      files: Array.isArray(ctx.files),
      warnings: "warnings" in ctx,
      providerMetadata: "providerMetadata" in ctx,
      responseId: typeof ctx.response?.id === "string"
    });
  }

  override beforeToolCall(ctx: ToolCallContext): ToolCallDecision | void {
    this._hookShapes.before.push({
      type: (ctx as { type?: unknown }).type,
      stepNumber: ctx.stepNumber,
      messageRoles: ctx.messages.map((message) => message.role),
      abortSignal: ctx.abortSignal instanceof AbortSignal
    });
    this._toolCallIdentity.beforeToolCall.push(ctx.requestId ?? null);
    this._beforeToolCallLog.push({
      toolName: ctx.toolName,
      inputJson: JSON.stringify(ctx.input)
    });
  }

  override afterToolCall(ctx: ToolCallResultContext): void {
    this._hookShapes.after.push({
      stepNumber: ctx.stepNumber,
      messageRoles: ctx.messages.map((message) => message.role),
      error: ctx.success
        ? null
        : ctx.error instanceof Error
          ? `${ctx.error.name}: ${ctx.error.message}`
          : `${typeof ctx.error}: ${JSON.stringify(ctx.error)}`
    });
    this._toolCallIdentity.afterToolCall.push(ctx.requestId ?? null);
    this._afterToolCallLog.push({
      toolName: ctx.toolName,
      inputJson: JSON.stringify(ctx.input),
      outputJson: ctx.success
        ? JSON.stringify(ctx.output)
        : JSON.stringify({ error: String(ctx.error) }),
      toolOutputJson: JSON.stringify(ctx.toolOutput),
      durationMs: ctx.durationMs,
      toolExecutionMs: ctx.toolExecutionMs
    });
  }

  override async getMessages(): Promise<UIMessage[]> {
    return this.messages;
  }

  async testChat(message: string): Promise<TestChatResult> {
    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      events: cb.events,
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls
    };
  }

  async getBeforeToolCallLog(): Promise<
    Array<{ toolName: string; inputJson: string }>
  > {
    return this._beforeToolCallLog;
  }

  async getStepLog(): Promise<
    Array<{
      finishReason: string;
      toolCallCount: number;
      toolResultCount: number;
    }>
  > {
    return this._stepLog;
  }

  async getAfterToolCallLog(): Promise<
    Array<{
      toolName: string;
      inputJson: string;
      outputJson: string;
      toolOutputJson: string;
      durationMs: number;
      toolExecutionMs: number;
    }>
  > {
    return this._afterToolCallLog;
  }
}

// ── Test agent: mid-turn context-overflow recovery ──────────────────

/**
 * Marker text seeded into the conversation before an overflow turn. The mock
 * model overflows **while this marker is still present in the prompt**, so a
 * turn only stops overflowing once compaction has actually removed the seeded
 * messages from what is sent. This makes the test verify compaction
 * *effectiveness* (the retry sends a genuinely shorter, summarized prompt) — not
 * just the retry plumbing — and guards against a regression where the in-memory
 * message cache is not refreshed after `session.compact()` (the retry would
 * then resend the marker and overflow forever).
 */
const SEED_OVERFLOW_MARKER = "earlier question";

function promptIncludesMarker(options: unknown): boolean {
  const prompt = (options as { prompt?: unknown[] })?.prompt ?? [];
  return JSON.stringify(prompt).includes(SEED_OVERFLOW_MARKER);
}

/**
 * Inspect a provider prompt (the model-message array the AI SDK is about to
 * send) and extract the tool-call/tool-result IDs and whether the recompacted
 * head summary is present. Lets a test assert that a mid-turn compaction splice
 * preserved tool pairing (every `tool-call` has a matching `tool-result`) and
 * actually substituted the recompacted head — not just that the turn finished.
 */
function extractToolPairing(options: unknown): {
  prompt: string;
  toolCalls: string[];
  toolResults: string[];
  hasSummary: boolean;
  headHasHistory: boolean;
} {
  const prompt =
    (options as { prompt?: Array<{ content?: unknown }> })?.prompt ?? [];
  const toolCalls: string[] = [];
  const toolResults: string[] = [];
  for (const msg of prompt) {
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as { type?: string; toolCallId?: string };
      if (p.type === "tool-call" && p.toolCallId) toolCalls.push(p.toolCallId);
      if (p.type === "tool-result" && p.toolCallId) {
        toolResults.push(p.toolCallId);
      }
    }
  }
  const json = JSON.stringify(prompt);
  return {
    prompt: json,
    toolCalls,
    toolResults,
    hasSummary: json.includes("compacted-summary"),
    // The recompacted head was prepended (not dropped): the seeded conversation
    // tail survives in every step's prompt.
    headHasHistory: json.includes("earlier answer")
  };
}

/**
 * A model that overflows (surfacing the AI SDK in-stream "prompt is too long"
 * error part, not a throw) **while the seeded marker is still in the prompt**,
 * and returns normal text once compaction has removed it. `alwaysOverflow`
 * forces an overflow on every call regardless — modelling a turn whose single
 * remaining message still exceeds the window, so compaction cannot save it.
 */
function createOverflowThenOkModel(
  onCall?: (options: unknown) => void,
  alwaysOverflow = false,
  emitPartialBeforeOverflow = false,
  /** After the overflow, the retry fails for another reason. */
  otherErrorOnRetry = false
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-overflow-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      onCall?.(options);
      const overflow = alwaysOverflow || promptIncludesMarker(options);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (overflow) {
            // Model a realistic overflow: the model streams some assistant
            // text first, THEN the provider rejects the now-too-long prompt
            // mid-turn. The AI SDK surfaces the rejection as an in-stream error
            // part, not a throw. The streamed text accumulates into a partial
            // assistant message before the error lands.
            if (emitPartialBeforeOverflow) {
              controller.enqueue({ type: "text-start", id: "t-partial" });
              controller.enqueue({
                type: "text-delta",
                id: "t-partial",
                delta: "partial answer before overflow"
              });
              controller.enqueue({ type: "text-end", id: "t-partial" });
            }
            controller.enqueue({
              type: "error",
              error: new Error(
                "AI_APICallError: prompt is too long: 213450 tokens > 200000 maximum"
              )
            });
            controller.close();
            return;
          }
          if (otherErrorOnRetry) {
            controller.enqueue({
              type: "error",
              error: new Error("the provider rejected the tool schema")
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "text-start", id: "t-ok" });
          controller.enqueue({
            type: "text-delta",
            id: "t-ok",
            delta: "recovered after compaction"
          });
          controller.enqueue({ type: "text-end", id: "t-ok" });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(20, 10)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * Exercises BOTH overflow layers in a single turn (the recommended config):
 * - Call 1: a tool call reporting `usage.inputTokens = 10`, which trips the
 *   proactive guard before step 2 (proactive compaction #1).
 * - Call 2 (step 2): an in-stream overflow error the proactive compaction could
 *   not prevent — the reactive backstop catches it (compaction #2) and retries.
 * - Call 3 (retry, step 1): succeeds with text.
 *
 * Proves the proactive guard and the reactive backstop cooperate: proactive
 * fires, the turn still overflows, reactive recovers it. Keyed off call count.
 */
function createProactiveThenReactiveModel(
  onCall?: (options: unknown) => void
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-proactive-then-reactive-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      onCall?.(options);
      callCount++;
      const step = callCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (step === 1) {
            const id = "tc1";
            controller.enqueue({
              type: "tool-input-start",
              id,
              toolName: "echo"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id,
              delta: JSON.stringify({ message: "ping" })
            });
            controller.enqueue({ type: "tool-input-end", id });
            controller.enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: "echo",
              input: JSON.stringify({ message: "ping" })
            });
            // Report high input usage so the proactive guard trips before step 2.
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("tool-calls"),
              usage: v3Usage(10, 5)
            });
          } else if (step === 2) {
            // Proactive compaction did not save the turn — overflow anyway.
            controller.enqueue({
              type: "error",
              error: new Error(
                "AI_APICallError: prompt is too long: 213450 tokens > 200000 maximum"
              )
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-ok" });
            controller.enqueue({
              type: "text-delta",
              id: "t-ok",
              delta: "recovered after compaction"
            });
            controller.enqueue({ type: "text-end", id: "t-ok" });
            controller.enqueue({
              type: "finish",
              finishReason: v3FinishReason("stop"),
              usage: v3Usage(20, 10)
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * A model whose `doStream` THROWS (rejects) on overflow rather than emitting an
 * in-stream `{ type: "error" }` part — the "top-level provider rejection" shape.
 * Returns normal text once the seeded marker is gone (after compaction).
 *
 * The recovery seam only fires on in-stream error parts, so this test asserts
 * the changeset's central AI-SDK assumption: `streamText` re-enqueues even a
 * thrown/rejected `doStream` as a `{ type: "error" }` stream part, so the
 * seam catches it and recovery still runs. If the SDK ever stopped doing this,
 * this test would fail — surfacing a real gap rather than a silent regression.
 */
function createThrowingThenOkModel(
  onCall?: (options: unknown) => void
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-throwing-overflow-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented in mock");
    },
    doStream(options: Record<string, unknown>) {
      onCall?.(options);
      if (promptIncludesMarker(options)) {
        // Top-level rejection (not an in-stream error part).
        return Promise.reject(
          new Error(
            "AI_APICallError: prompt is too long: 213450 tokens > 200000 maximum"
          )
        );
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-ok" });
          controller.enqueue({
            type: "text-delta",
            id: "t-ok",
            delta: "recovered after compaction"
          });
          controller.enqueue({ type: "text-end", id: "t-ok" });
          controller.enqueue({
            type: "finish",
            finishReason: v3FinishReason("stop"),
            usage: v3Usage(20, 10)
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

type OverflowChatResult = {
  done: boolean;
  error?: string;
  /** Times the caller's `onInterrupted` ran (set where a test reads it). */
  interruptedCalls?: number;
  compactionCount: number;
  modelCalls: number;
  /** Count of `chat:context:compacted` observability events (dedupe guard). */
  compactionEvents: number;
  /** `ctx.classification` seen by `onChatError`, if it was invoked. */
  errorClassification?: string;
  /** `ctx.continuation` seen by `beforeTurn` on each attempt of the turn. */
  beforeTurnContinuations: boolean[];
  /** Whether each model call's prompt still contained the seeded marker. */
  promptIncludedSeedMarker: boolean[];
  /** The turn's status, for the paths that return one. */
  status?: string;
  /** The terminal (`done`) frames broadcast for the turn. */
  terminalFrames?: Array<{ error?: boolean; outcome?: string }>;
  /** The terminal record a client that connects later would get. */
  terminalRecord?: string | null;
  /** Each `onChatResponse` call for the turn. */
  responses?: Array<{ status: string; continuation: boolean }>;
};

/**
 * Exercises the opt-in reactive compact-and-retry backstop. Each test method
 * toggles `contextOverflow.reactive` so a single agent can cover both the
 * recovers-and-succeeds and stays-terminal-when-off cases.
 */
/** A tool result long enough that truncation shortens it. */
const OLD_TOOL_OUTPUT = `old result ${"y".repeat(4000)}`;

export class OverflowRecoveryTestAgent extends Think {
  compactionCount = 0;
  modelCalls = 0;
  proactiveMode = false;
  proactiveMultiFire = false;
  stepMessages?: "append" | "prepend" | ModelMessage[];
  compactionNoOp = false;
  otherErrorOnRetry = false;
  compactionThrows = false;
  alwaysOverflow = false;
  emitPartialBeforeOverflow = false;
  abortDuringRecovery = false;
  abortDuringCompaction = false;
  combinedProactiveReactive = false;
  throwOnOverflow = false;
  compactionEvents = 0;
  errorClassification?: string;
  beforeTurnContinuations: boolean[] = [];
  promptIncludedSeedMarker: boolean[] = [];
  /** Full payload of each `chat:context:compacted` event (observability contract). */
  compactionEventPayloads: Array<Record<string, unknown>> = [];
  /** Tool-call/result pairing + recompacted-head presence per model step (multi-fire). */
  proactiveStepPrompts: Array<{
    prompt: string;
    toolCalls: string[];
    toolResults: string[];
    hasSummary: boolean;
    headHasHistory: boolean;
  }> = [];
  private _model?: LanguageModel;
  /** A restarted isolate arms what the test armed before its reset. */
  private readonly _armedOnStart = this.#armFromStorage();

  override maxSteps = 3;

  /** `echo` comes from `beforeTurn`, with its own formatter. */
  echoFromBeforeTurn = false;

  override beforeTurn(ctx: TurnContext): TurnConfig | void {
    this.beforeTurnContinuations.push(ctx.continuation);
    if (this.echoFromBeforeTurn) {
      return {
        tools: {
          echo: tool({
            description: "Echo a message back",
            inputSchema: z.object({ message: z.string() }),
            execute: async ({ message }: { message: string }) => ({
              said: message
            }),
            toModelOutput: ({ output }) => ({
              type: "text",
              value: `formatted ${output.said}`
            })
          })
        }
      };
    }
  }

  override beforeStep(
    ctx: PrepareStepContext
  ): (StepConfig & { messages: ModelMessage[] }) | void {
    if (this.stepMessages === "prepend") {
      return {
        messages: [
          { role: "user", content: "Prepended per-step context" },
          ...ctx.messages.filter(
            (m) =>
              !(m.role === "user" && m.content === "Prepended per-step context")
          )
        ]
      };
    }
    if (this.stepMessages === "append") {
      return {
        messages: [
          ...ctx.messages,
          { role: "user", content: "Additional per-step context" }
        ]
      };
    }
    if (ctx.stepNumber > 0 && this.stepMessages) {
      return { messages: this.stepMessages };
    }
  }

  override _emit(
    type: ObservabilityEvent["type"],
    payload: Record<string, unknown> = {}
  ): void {
    if (type === "chat:context:compacted") {
      this.compactionEvents++;
      this.compactionEventPayloads.push(payload);
    }
    super._emit(type, payload);
  }

  /** What each `onChatError` call was handed: `Error`, or its type. */
  chatErrorKinds: string[] = [];

  getChatErrorKindsForTest(): string[] {
    return this.chatErrorKinds;
  }

  override onChatError(error: unknown, ctx?: ChatErrorContext): unknown {
    this.chatErrorKinds.push(error instanceof Error ? "Error" : typeof error);
    this.errorClassification = ctx?.classification;
    return super.onChatError(error, ctx);
  }

  getSystemPrompt(): string {
    return "You are a context-overflow recovery test assistant.";
  }

  getTools(): ToolSet {
    // Only used in proactive / combined mode to drive a multi-step turn so
    // `beforeStep` sees a prior step's model-reported usage and the guard fires.
    if (!this.proactiveMode && !this.combinedProactiveReactive) return {};
    if (this.echoFromBeforeTurn) return {};
    return {
      echo: tool({
        description: "Echo a message back",
        inputSchema: z.object({ message: z.string() }),
        execute: async ({ message }: { message: string }) => `pong: ${message}`
      })
    };
  }

  getModel(): LanguageModel {
    if (!this._model) {
      // Record each model invocation: count (to assert a retry happened) and,
      // for the overflow model, whether the seeded marker was still in the
      // prompt (to assert compaction actually removed it on the retry).
      const onCall = (options?: unknown) => {
        this.modelCalls++;
        if (this.proactiveMode) {
          // Capture the spliced prompt's tool pairing + recompacted-head
          // presence per step, so the multi-fire test can assert structural
          // integrity (not just a clean completion).
          this.proactiveStepPrompts.push(extractToolPairing(options));
        } else if (!this.proactiveMode) {
          this.promptIncludedSeedMarker.push(promptIncludesMarker(options));
        }
      };
      this._model = this.throwOnOverflow
        ? createThrowingThenOkModel(onCall)
        : this.combinedProactiveReactive
          ? createProactiveThenReactiveModel(onCall)
          : this.proactiveMultiFire
            ? createTwoToolThenTextModel(
                onCall,
                this.ctx.storage.kv.get<boolean>(RESUME_ARMED_KEY)
                  ? () => this.#resumeStep()
                  : undefined
              )
            : this.proactiveMode
              ? createMockToolModel(onCall)
              : createOverflowThenOkModel(
                  onCall,
                  this.alwaysOverflow,
                  this.emitPartialBeforeOverflow,
                  this.otherErrorOnRetry
                );
    }
    return this._model;
  }

  override classifyChatError(
    error: unknown,
    ctx?: ChatErrorContext
  ): ChatErrorClassification | void {
    const text = error instanceof Error ? error.message : String(error);
    if (
      /prompt is too long|context length|context_length_exceeded/i.test(text)
    ) {
      // Abort-during-recovery seam: classifyChatError is consulted at the
      // overflow stream seam (synchronously, before the driver decides to
      // compact and retry). Cancelling the in-flight turn here via the threaded
      // ctx.requestId lets the test deterministically simulate a user abort
      // landing between the overflow and the retry.
      if (this.abortDuringRecovery && ctx?.requestId) {
        this.cancelChat(ctx.requestId);
      }
      return "context_overflow";
    }
  }

  override configureSession(session: Session): Session {
    return session.onCompaction(async (messages) => {
      this.compactionCount++;
      this.compactedBranches.push(messages.map((m) => m.id));
      // A stop that lands while the history is being compacted.
      if (this.abortDuringCompaction) this.abortAllRequests();
      if (this.compactionThrows) throw new Error("Test compaction failed");
      // `compactionNoOp` simulates a history that can't be shortened (e.g. one
      // tool result alone exceeds the window) so the reactive backstop must
      // fall through to a terminal error instead of looping.
      if (this.compactionNoOp) return null;
      // Collapse only the first message so a non-empty tail always survives —
      // enough to prove compaction shortened history and the retry can proceed.
      if (messages.length < 2) return null;
      return {
        summary: "compacted-summary",
        fromMessageId: messages[0].id,
        toMessageId: messages[0].id
      };
    });
  }

  override async getMessages(): Promise<UIMessage[]> {
    return this.messages;
  }

  /**
   * Returns the final persisted transcript as compact `role:text` tuples so a
   * test can assert the shape after a recovery (e.g. that a reactive retry does
   * not leave an orphan truncated assistant message behind).
   */
  async getTranscriptSummary(): Promise<Array<{ role: string; text: string }>> {
    return this.messages.map((m) => ({
      role: m.role,
      text: m.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("")
    }));
  }

  async testChat(
    message: string,
    enabled: boolean,
    opts?: {
      noOpCompaction?: boolean;
      alwaysOverflow?: boolean;
      emitPartialBeforeOverflow?: boolean;
      maxRetries?: number;
      otherErrorOnRetry?: boolean;
    }
  ): Promise<OverflowChatResult> {
    this.contextOverflow = {
      reactive: enabled,
      ...(opts?.maxRetries !== undefined && { maxRetries: opts.maxRetries })
    };
    this.otherErrorOnRetry = opts?.otherErrorOnRetry ?? false;
    this._model = undefined;
    this.compactionNoOp = opts?.noOpCompaction ?? false;
    this.alwaysOverflow = opts?.alwaysOverflow ?? false;
    this.emitPartialBeforeOverflow = opts?.emitPartialBeforeOverflow ?? false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    // Seed a prior turn so the compaction range leaves a usable tail.
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * Reactive recovery is enabled, but the turn is aborted at the overflow seam
   * (classifyChatError cancels the in-flight request). The driver must NOT
   * compact or retry an aborted turn — it falls through to the terminal
   * delivery instead. Asserts the abort responsiveness fix: no compaction, no
   * second model call.
   */
  async testChatAbortDuringRecovery(
    message: string
  ): Promise<OverflowChatResult> {
    this.contextOverflow = { reactive: true };
    this.compactionNoOp = false;
    this.alwaysOverflow = false;
    this.emitPartialBeforeOverflow = false;
    this.abortDuringRecovery = true;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * Enable reactive recovery and seed a prior turn, for driving the WebSocket
   * turn path (`_handleChatRequest` → `_streamResult`) from a test that sends a
   * raw chat-request frame rather than calling `chat()`.
   */
  async enableOverflowRecoveryForWsTest(opts?: {
    abortDuringRecovery?: boolean;
  }): Promise<void> {
    this.contextOverflow = { reactive: true };
    this.compactionNoOp = false;
    this.proactiveMode = false;
    this.abortDuringRecovery = opts?.abortDuringRecovery ?? false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });
  }

  async getOverflowStats(): Promise<{
    compactionCount: number;
    modelCalls: number;
    compactionEvents: number;
    promptIncludedSeedMarker: boolean[];
    compactionEventPayloads: Array<Record<string, unknown>>;
  }> {
    return {
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker,
      compactionEventPayloads: this.compactionEventPayloads
    };
  }

  /** Per-step tool pairing + recompacted-head presence (multi-fire proactive). */
  async getProactiveStepPrompts(): Promise<
    Array<{
      prompt: string;
      toolCalls: string[];
      toolResults: string[];
      hasSummary: boolean;
      headHasHistory: boolean;
    }>
  > {
    return this.proactiveStepPrompts;
  }

  /**
   * Drives a multi-step (tool) turn with the proactive guard set low enough
   * that the first step's model-reported usage trips it, so the guard compacts
   * mid-turn before the next step. Reactive backstop is left off to isolate the
   * proactive path.
   */
  async testProactive(
    message: string,
    stepMessages?: "append" | ModelMessage[]
  ): Promise<OverflowChatResult> {
    this.stepMessages = stepMessages;
    this.proactiveMode = true;
    this.compactionNoOp = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];
    // The mock tool model reports usage.inputTokens = 10 on the first step;
    // a budget of 10 with the default 0.9 headroom (threshold 9) trips before
    // the second step. Reactive off isolates the proactive path.
    this.contextOverflow = { proactive: { maxInputTokens: 10 } };

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /** `testProactive` with `echo` given by `beforeTurn`, not `getTools()`. */
  async testProactiveWithTurnTool(
    message: string
  ): Promise<OverflowChatResult> {
    this.echoFromBeforeTurn = true;
    try {
      return await this.testProactive(message);
    } finally {
      this.echoFromBeforeTurn = false;
    }
  }

  /**
   * Drives a 3-step tool turn (two tool calls, then text) with the proactive
   * guard budget low enough that the prior step's usage trips it before BOTH
   * step 2 and step 3. With `maxRetries: 2` the guard may compact twice in one
   * run, exercising the multi-fire splice / re-baseline path
   * (`_turnModelMessageBaseline`) that a single-fire run never reaches. A clean
   * completion proves the second splice did not corrupt the prompt (e.g. drop a
   * tool result or duplicate the recompacted head).
   */
  async testProactiveMultiFire(
    message: string,
    maxCompactions = 2,
    endWithAssistant = false,
    stepMessages?: "prepend"
  ): Promise<OverflowChatResult> {
    this.stepMessages = stepMessages;
    this.proactiveMode = true;
    this.proactiveMultiFire = true;
    this.compactionNoOp = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];
    // Budget 10 with the default 0.9 headroom (threshold 9): each tool-call
    // step reports usage.inputTokens = 10, so the guard trips before step 2 AND
    // step 3. proactive.maxCompactions: 2 lets it compact on both (independent
    // of the reactive maxRetries budget).
    this.contextOverflow = {
      proactive: { maxInputTokens: 10, maxCompactions }
    };

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });
    // A longer history than the compacted head, for a prompt beforeStep
    // rewrites.
    if (stepMessages === "prepend") {
      for (let n = 0; n < 3; n++) {
        await this.session.appendMessage({
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text: `older question ${n}` }]
        });
        await this.session.appendMessage({
          id: crypto.randomUUID(),
          role: "assistant",
          parts: [{ type: "text", text: `older answer ${n}` }]
        });
      }
    }

    const cb = new TestCollectingCallback();
    // Programmatic input may end with an assistant message of its own.
    await this.chat(
      endWithAssistant
        ? [
            {
              id: "supplied-question",
              role: "user",
              parts: [{ type: "text", text: message }]
            },
            {
              id: "supplied-assistant",
              role: "assistant",
              parts: [{ type: "text", text: "a supplied answer" }]
            }
          ]
        : message,
      cb
    );
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * The proactive guard armed for a tool, tool, text turn that compacts
   * once, for turns a client starts; a fresh model per turn.
   */
  async armProactiveForTest(): Promise<void> {
    this.proactiveMode = true;
    this.proactiveMultiFire = true;
    this.compactionNoOp = false;
    this.contextOverflow = {
      proactive: { maxInputTokens: 10, maxCompactions: 1 }
    };
    this._model = undefined;
  }

  /** The reactive backstop on, and every model call overflowing or not. */
  async armReactiveForTest(alwaysOverflow: boolean): Promise<void> {
    this.proactiveMode = false;
    this.proactiveMultiFire = false;
    this.compactionNoOp = false;
    this.alwaysOverflow = alwaysOverflow;
    this.contextOverflow = { reactive: true };
    this._model = undefined;
  }

  /**
   * An old tool result far outside the recent window, then a turn the
   * guard compacts (its summary covers only the first message, so the old
   * result survives it).
   */
  async testProactiveWithOldToolResult(
    fillers = 10
  ): Promise<OverflowChatResult> {
    await this.session.appendMessage({
      id: "old-question",
      role: "user",
      parts: [{ type: "text", text: "an old question" }]
    });
    await this.session.appendMessage({
      id: "old-answer",
      role: "assistant",
      parts: [
        {
          type: "tool-echo",
          toolCallId: "old-call",
          state: "output-available",
          input: { message: "old" },
          output: OLD_TOOL_OUTPUT
        } as UIMessage["parts"][number]
      ]
    });
    for (let n = 0; n < fillers; n++) {
      await this.session.appendMessage({
        id: crypto.randomUUID(),
        role: n % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `filler ${n}` }]
      });
    }
    this._model = undefined;
    return this.testProactiveMultiFire("use the echo tool", 1);
  }

  async getMessageIdsForTest(): Promise<Array<{ id: string; role: string }>> {
    return this.messages.map((m) => ({ id: m.id, role: m.role }));
  }

  /**
   * The armed guard and a reset before the turn's second model call, kept
   * in storage so the restarted isolate resumes the same turn.
   */
  async armResumeForTest(): Promise<void> {
    this.ctx.storage.kv.put(RESUME_ARMED_KEY, true);
    this.#armFromStorage();
  }

  /** Seed an earlier exchange, then chat, with the armed config as is. */
  async chatArmedForTest(message: string): Promise<void> {
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });
    await this.chat(message, new TestCollectingCallback());
  }

  #armFromStorage(): boolean {
    if (!this.ctx.storage.kv.get<boolean>(RESUME_ARMED_KEY)) return false;
    this.proactiveMode = true;
    this.proactiveMultiFire = true;
    this.compactionNoOp = false;
    this.contextOverflow = {
      proactive: { maxInputTokens: 10, maxCompactions: 1 }
    };
    this._model = undefined;
    return true;
  }

  /** The model's step: counted in storage; a reset cuts the second call once. */
  #resumeStep(): number {
    const kv = this.ctx.storage.kv;
    const step = (kv.get<number>(RESUME_STEP_KEY) ?? 0) + 1;
    if (step === 2 && !kv.get<boolean>(RESUME_RESET_KEY)) {
      kv.put(RESUME_RESET_KEY, true);
      // What the turn wrote so far is on disk, as a moment later in a real
      // reset; then the isolate goes, mid-call.
      void this.ctx.storage
        .sync()
        .then(() => this.ctx.abort("test: forced reset"));
      return -1;
    }
    kv.put(RESUME_STEP_KEY, step);
    return step;
  }

  /** The ids of each branch a compaction was given. */
  compactedBranches: string[][] = [];

  async getCompactedBranches(): Promise<string[][]> {
    return this.compactedBranches;
  }

  /**
   * Drives the 3-step tool turn with the proactive guard but a no-op compaction
   * and the DEFAULT budget (`maxRetries` unset → proactive cap 1). The guard
   * trips before step 2, attempts compaction (a no-op), consumes its single
   * slot, and emits exactly one `chat:context:compacted` event. Before step 3
   * the cap is already spent, so it must NOT attempt again — locking the bound
   * that a persistent no-op cannot emit/compact on every step. The turn still
   * completes (proactive failure is best-effort; the step proceeds uncompacted).
   */
  async testProactiveNoOp(
    message: string,
    compactionThrows = false
  ): Promise<OverflowChatResult> {
    this.stepMessages = "append";
    this.compactionThrows = compactionThrows;
    this.proactiveMode = true;
    this.proactiveMultiFire = true;
    this.compactionNoOp = true;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];
    // Default budget: maxRetries unset → proactive cap = max(1, 1) = 1.
    this.contextOverflow = { proactive: { maxInputTokens: 10 } };

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * Drives the programmatic turn path (`saveMessages` →
   * `_runProgrammaticMessagesTurn`) to verify overflow recovery extends there
   * too, not just the WebSocket / chat() paths.
   */
  async testProgrammatic(message: string): Promise<OverflowChatResult> {
    this.contextOverflow = { reactive: true };
    this.compactionNoOp = false;
    this.proactiveMode = false;
    this.alwaysOverflow = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: message }]
      }
    ]);

    return {
      done: result.status === "completed",
      error: result.status === "error" ? (result.error ?? "error") : undefined,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /** Reset the counters and seed the history whose head overflows. */
  private async _seedReactiveOverflow(): Promise<void> {
    this.contextOverflow = { reactive: true };
    this.compactionNoOp = false;
    this.proactiveMode = false;
    this.alwaysOverflow = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];
    this._terminalFrames = [];
    this._responses = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });
  }

  private _terminalFrames: Array<{ error?: boolean; outcome?: string }> = [];
  private _responses: Array<{ status: string; continuation: boolean }> = [];

  override onChatResponse(result: ChatResponseResult): void {
    this._responses.push({
      status: result.status,
      continuation: result.continuation
    });
  }

  override broadcast(
    msg: string | ArrayBuffer | ArrayBufferView,
    without?: string[]
  ): void {
    if (typeof msg === "string") {
      try {
        const frame = JSON.parse(msg) as {
          done?: boolean;
          error?: boolean;
          outcome?: string;
        };
        if (frame.done) {
          this._terminalFrames.push({
            ...(frame.error !== undefined && { error: frame.error }),
            ...(frame.outcome !== undefined && { outcome: frame.outcome })
          });
        }
      } catch {
        // not a JSON frame
      }
    }
    super.broadcast(msg, without);
  }

  private async _overflowResult(
    result: SaveMessagesResult
  ): Promise<OverflowChatResult> {
    const record = await this.ctx.storage.get<{ body: string }>(
      "cf:chat:last-terminal"
    );
    return {
      status: result.status,
      responses: [...this._responses],
      terminalFrames: [...this._terminalFrames],
      terminalRecord: record?.body ?? null,
      done: result.status === "completed",
      error: result.status === "error" ? (result.error ?? "error") : undefined,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /** An overflow during `continueLastTurn` is compacted and retried too. */
  async testContinueOverflow(
    alwaysOverflow = false
  ): Promise<OverflowChatResult> {
    await this._seedReactiveOverflow();
    this.alwaysOverflow = alwaysOverflow;
    this._model = undefined;
    return this._overflowResult(await this.continueLastTurn());
  }

  /** An overflow during the recovery retry is compacted and retried too. */
  async testRetryOverflow(
    message: string,
    alwaysOverflow = false
  ): Promise<OverflowChatResult> {
    await this._seedReactiveOverflow();
    this.alwaysOverflow = alwaysOverflow;
    this._model = undefined;
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: message }]
    });
    const retry = (
      this as unknown as {
        _retryLastUserTurn(): Promise<SaveMessagesResult>;
      }
    )._retryLastUserTurn();
    return this._overflowResult(await retry);
  }

  /**
   * The turn is stopped while its history is being compacted: the turn must
   * not run the model again.
   */
  async testProgrammaticAbortDuringCompaction(
    message: string
  ): Promise<OverflowChatResult> {
    await this._seedReactiveOverflow();
    this.abortDuringCompaction = true;
    try {
      return this._overflowResult(
        await this.saveMessages([
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text: message }]
          }
        ])
      );
    } finally {
      this.abortDuringCompaction = false;
    }
  }

  /**
   * Programmatic (`saveMessages`) twin of the abort-during-recovery test: the
   * turn is cancelled at the overflow seam, so the driver must skip compaction
   * and the retry and surface the overflow terminally.
   */
  async testProgrammaticAbortDuringRecovery(
    message: string
  ): Promise<OverflowChatResult> {
    this.contextOverflow = { reactive: true };
    this.compactionNoOp = false;
    this.proactiveMode = false;
    this.alwaysOverflow = false;
    this.abortDuringRecovery = true;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: message }]
      }
    ]);

    return {
      done: result.status === "completed",
      error: result.status === "error" ? (result.error ?? "error") : undefined,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * Drives a single turn with BOTH layers enabled: the proactive guard fires
   * before step 2, the turn still overflows, and the reactive backstop recovers
   * it. Verifies the two layers cooperate (the recommended config).
   */
  async testCombinedProactiveReactive(
    message: string
  ): Promise<OverflowChatResult> {
    this.combinedProactiveReactive = true;
    this.proactiveMode = true;
    this.compactionNoOp = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];
    // Proactive guard trips on the step-1 usage (inputTokens 10 ≥ threshold 9);
    // reactive (default maxRetries 1) catches the residual step-2 overflow.
    this.contextOverflow = {
      reactive: true,
      proactive: { maxInputTokens: 10 }
    };

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      interruptedCalls: cb.interruptedCalls,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }

  /**
   * Reactive recovery driven by a provider that REJECTS `doStream` (a top-level
   * throw) rather than emitting an in-stream error part. Asserts the AI SDK
   * re-enqueues the rejection as a `{ type: "error" }` stream part so the
   * recovery seam still catches it and the turn recovers.
   */
  async testChatThrowingOverflow(message: string): Promise<OverflowChatResult> {
    this.contextOverflow = { reactive: true };
    this.throwOnOverflow = true;
    this.compactionNoOp = false;
    this.proactiveMode = false;
    this.compactionCount = 0;
    this.modelCalls = 0;
    this.compactionEvents = 0;
    this.errorClassification = undefined;
    this.beforeTurnContinuations = [];
    this.promptIncludedSeedMarker = [];
    this.compactionEventPayloads = [];
    this.proactiveStepPrompts = [];

    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "earlier question" }]
    });
    await this.session.appendMessage({
      id: crypto.randomUUID(),
      role: "assistant",
      parts: [{ type: "text", text: "earlier answer" }]
    });

    const cb = new TestCollectingCallback();
    await this.chat(message, cb);
    return {
      done: cb.doneCalled,
      error: cb.errorMessage,
      compactionCount: this.compactionCount,
      modelCalls: this.modelCalls,
      compactionEvents: this.compactionEvents,
      errorClassification: this.errorClassification,
      beforeTurnContinuations: this.beforeTurnContinuations,
      promptIncludedSeedMarker: this.promptIncludedSeedMarker
    };
  }
}

/**
 * The overflow agent with a `whenChanged: "remind"` block: its value
 * changes after the prompt was frozen, so the next turn's question carries
 * the change as a reminder.
 */
export class OverflowReminderTestAgent extends OverflowRecoveryTestAgent {
  #environment: string | null = null;

  override configureContext(): ContextConfig[] {
    return [
      {
        label: "environment",
        provider: { get: async () => this.#environment },
        whenChanged: "remind"
      }
    ];
  }

  /**
   * A turn with the block as first sent, a turn whose question delivers
   * its change as a reminder, then a turn the proactive guard compacts:
   * the reminder is recorded on the second turn's question, which the
   * third turn's prompt still holds.
   */
  async testProactiveAfterReminder(): Promise<OverflowChatResult> {
    // A fresh model for each turn: its steps count from one.
    const freshModel = () => {
      (this as unknown as { _model: unknown })._model = undefined;
    };
    // The first two turns run their tools with no guard, so nothing
    // compacts (a compaction would take the new value into the prompt).
    const plain = async (message: string) => {
      freshModel();
      this.proactiveMode = true;
      this.proactiveMultiFire = true;
      this.contextOverflow = undefined;
      await this.chat(message, new TestCollectingCallback());
    };
    this.#environment = "Today is Monday.";
    await plain("use the echo tool");
    this.#environment = "Today is Tuesday.";
    await plain("use the echo tool again");
    freshModel();
    return this.testProactiveMultiFire("and once more", 1);
  }
}
