/**
 * Test agent for Think client-side tool support.
 *
 * Uses a mock model that emits tool calls on the first invocation
 * and text on subsequent invocations (after tool results are applied).
 */

import type { LanguageModel, ToolSet, UIMessage } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { Think } from "../../think";
import { getCurrentAgent } from "agents";
import type {
  ChatErrorContext,
  ChunkContext,
  ChatResponseResult,
  MessageConcurrency,
  StreamCallback,
  TurnConfig,
  TurnContext
} from "../../think";
import {
  LiveReply,
  StreamAccumulator,
  toolApprovalUpdate,
  toolResultUpdate,
  type ClientToolSchema,
  type ToolPartUpdate
} from "agents/chat";

function createClientToolMockModel(): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-client-tool-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          if (!hasToolResult && callCount === 1) {
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-client-1",
              toolName: "client_action"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-client-1",
              delta: JSON.stringify({ action: "do_thing" })
            });
            controller.enqueue({
              type: "tool-input-end",
              id: "tc-client-1"
            });
            // Finalize the call so the part is `input-available`: a result
            // only applies (and continues) for a call awaiting one.
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-client-1",
              toolName: "client_action",
              input: JSON.stringify({ action: "do_thing" })
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-cont" });
            controller.enqueue({
              type: "text-delta",
              id: "t-cont",
              delta: "Continuation after tool"
            });
            controller.enqueue({ type: "text-end", id: "t-cont" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }

          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Emits a client tool call (`tc-client-1`), then keeps the stream OPEN for a
// while (a series of timed gaps) before finishing. That open window is the
// #1649 race: the `tool-input-available` chunk has already been broadcast to
// the client — which can resolve the tool and send `cf_agent_tool_result` —
// but the assistant message hasn't been persisted yet. On the continuation
// invocation it emits plain text.
export function createSlowClientToolMockModel(
  delayMs: number,
  trailingGaps: number,
  finishReason: "tool-calls" | "stop" = "tool-calls",
  onPrompt?: (prompt: unknown[]) => void,
  /** Awaited after the tool call, before the trailing text: a test's gate. */
  hold?: () => Promise<void>,
  /** The tool it calls, and with what: the client tool unless a test says. */
  call: { toolName: string; input: unknown } = {
    toolName: "client_action",
    input: { action: "do_thing" }
  }
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-slow-client-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      onPrompt?.(messages);
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );

      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          if (!hasToolResult && callCount === 1) {
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-client-1",
              toolName: call.toolName
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-client-1",
              delta: JSON.stringify(call.input)
            });
            controller.enqueue({
              type: "tool-input-end",
              id: "tc-client-1"
            });
            // Finalize the tool call NOW so the SDK emits `tool-input-available`
            // mid-stream (a tool part left at `input-streaming` is only promoted
            // at `finish`, which is too late to model the race).
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-client-1",
              toolName: call.toolName,
              input: JSON.stringify(call.input)
            });
            // Hold the stream open with trailing text so a client tool result
            // can arrive before the end-of-stream persist (the #1649 window).
            // Streaming real chunks (not silent gaps) keeps the stall watchdog
            // happy and guarantees the tool call is already in the accumulator.
            controller.enqueue({ type: "text-start", id: "t-trail" });
            await hold?.();
            for (let i = 0; i < trailingGaps; i++) {
              await new Promise((r) => setTimeout(r, delayMs));
              controller.enqueue({
                type: "text-delta",
                id: "t-trail",
                delta: "."
              });
            }
            controller.enqueue({ type: "text-end", id: "t-trail" });
            controller.enqueue({
              type: "finish",
              finishReason,
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-cont" });
            controller.enqueue({
              type: "text-delta",
              id: "t-cont",
              delta: "Continuation after tool"
            });
            controller.enqueue({ type: "text-end", id: "t-cont" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }

          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Chains client tool calls across steps (#2443): `tc-chain-1` on the user
// turn, `tc-chain-2` on the first continuation, then text. The second call
// holds its stream open after the tool call until `holdSecondCall` resolves,
// so a test can answer that tool while the continuation still streams.
function createChainedClientToolModel(hooks: {
  holdSecondCall: () => Promise<void>;
  onCall: (toolResultCount: number) => void;
}): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-chained-client-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      const prompt = (options as { prompt?: Array<{ role?: string }> }).prompt;
      const results = (prompt ?? []).filter((m) => m.role === "tool").length;
      hooks.onCall(results);
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (results < 2) {
            const id = `tc-chain-${results + 1}`;
            const input = JSON.stringify({ action: id });
            controller.enqueue({
              type: "tool-call",
              toolCallId: id,
              toolName: "client_action",
              input
            });
            if (results === 1) await hooks.holdSecondCall();
          } else {
            controller.enqueue({ type: "text-start", id: "t-chain" });
            controller.enqueue({
              type: "text-delta",
              id: "t-chain",
              delta: "Both steps done"
            });
            controller.enqueue({ type: "text-end", id: "t-chain" });
          }
          controller.enqueue({
            type: "finish",
            finishReason: results < 2 ? "tool-calls" : "stop",
            usage: { inputTokens: 10, outputTokens: 5 }
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/** A test-controlled gate: `wait()` resolves once `open()` is called. */
class LatchForTest {
  #open = false;
  #waiters: Array<() => void> = [];
  get isWaiting(): boolean {
    return this.#waiters.length > 0;
  }
  wait(): Promise<void> {
    if (this.#open) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
  open(): void {
    this.#open = true;
    for (const resolve of this.#waiters.splice(0)) resolve();
  }
}

// Reproduces #1649's headline race (abhagsain's debug-log analysis): the model
// emits parallel client tool calls SEQUENTIALLY within one step. It streams a
// FAST tool's `tool-input-available` first, then holds the stream open (trailing
// text gaps) before emitting a SLOW tool's call and finishing. The fast tool's
// result can therefore arrive at the server BEFORE the slow tool has even been
// streamed — so no batch check can see the slow sibling yet. On the continuation
// invocation (tool results present) it emits plain text.
function createMidStreamParallelToolModel(
  gapMs: number,
  gapsBeforeSlow: number,
  gapsAfterSlow: number
): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-midstream-parallel-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );

      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          if (!hasToolResult && callCount === 1) {
            // Fast tool — emitted and finalized FIRST.
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-fast",
              toolName: "fast_tool"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-fast",
              delta: JSON.stringify({ action: "fast" })
            });
            controller.enqueue({ type: "tool-input-end", id: "tc-fast" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-fast",
              toolName: "fast_tool",
              input: JSON.stringify({ action: "fast" })
            });
            // Hold the stream open with trailing text — the window during which
            // the client resolves `tc-fast` while `tc-slow` is NOT yet emitted.
            controller.enqueue({ type: "text-start", id: "t-mid" });
            for (let i = 0; i < gapsBeforeSlow; i++) {
              await new Promise((r) => setTimeout(r, gapMs));
              controller.enqueue({
                type: "text-delta",
                id: "t-mid",
                delta: "."
              });
            }
            // Slow tool — emitted only AFTER the gap.
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-slow",
              toolName: "slow_tool"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-slow",
              delta: JSON.stringify({ action: "slow" })
            });
            controller.enqueue({ type: "tool-input-end", id: "tc-slow" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-slow",
              toolName: "slow_tool",
              input: JSON.stringify({ action: "slow" })
            });
            // Keep the stream open after the slow tool too, so a client result
            // for it can also land mid-stream (the all-fast batch scenario).
            for (let i = 0; i < gapsAfterSlow; i++) {
              await new Promise((r) => setTimeout(r, gapMs));
              controller.enqueue({
                type: "text-delta",
                id: "t-mid",
                delta: "."
              });
            }
            controller.enqueue({ type: "text-end", id: "t-mid" });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-cont" });
            controller.enqueue({
              type: "text-delta",
              id: "t-cont",
              delta: "Continuation after parallel tools"
            });
            controller.enqueue({ type: "text-end", id: "t-cont" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }

          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/** The prompt the server-approval model was last asked with. */
let lastServerApprovalPrompt: unknown[] = [];
function createServerApprovalToolMockModel(): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-server-approval-tool-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      lastServerApprovalPrompt = messages;
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (!hasToolResult) {
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-server-approval-1",
              toolName: "updateTrigger"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-server-approval-1",
              delta: JSON.stringify({ enabled: true })
            });
            controller.enqueue({
              type: "tool-input-end",
              id: "tc-server-approval-1"
            });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-server-approval-1",
              toolName: "updateTrigger",
              input: JSON.stringify({ enabled: true })
            });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: undefined },
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: 0,
                  cacheWrite: 0
                },
                outputTokens: { total: 5, text: 5, reasoning: 0 }
              }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-approved" });
            controller.enqueue({
              type: "text-delta",
              id: "t-approved",
              delta: "Trigger updated"
            });
            controller.enqueue({ type: "text-end", id: "t-approved" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage: {
                inputTokens: {
                  total: 20,
                  noCache: 20,
                  cacheRead: 0,
                  cacheWrite: 0
                },
                outputTokens: { total: 10, text: 10, reasoning: 0 }
              }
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
 * #2185: one assistant turn that first calls a server tool that runs, then, in
 * a later step of the same turn, calls the approval tool, so both parts land in
 * one assistant message.
 */
function createSequentialApprovalMockModel(): LanguageModel {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 }
  };
  const toolResultNames = (prompt: unknown[]): string[] =>
    prompt.flatMap((message) => {
      const record = message as { role?: string; content?: unknown };
      if (record.role !== "tool" || !Array.isArray(record.content)) return [];
      return record.content.map(
        (part) => (part as { toolName?: string }).toolName ?? ""
      );
    });
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-sequential-approval-model",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      const results = toolResultNames(
        (options as { prompt?: unknown[] }).prompt ?? []
      );
      const call = (toolCallId: string, toolName: string, input: unknown) => [
        { type: "tool-input-start", id: toolCallId, toolName },
        {
          type: "tool-input-delta",
          id: toolCallId,
          delta: JSON.stringify(input)
        },
        { type: "tool-input-end", id: toolCallId },
        {
          type: "tool-call",
          toolCallId,
          toolName,
          input: JSON.stringify(input)
        }
      ];
      const chunks: Array<Record<string, unknown>> = results.includes(
        "updateTrigger"
      )
        ? [
            { type: "text-start", id: "t-done" },
            { type: "text-delta", id: "t-done", delta: "Trigger updated" },
            { type: "text-end", id: "t-done" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage
            }
          ]
        : results.includes("lookupTrigger")
          ? [
              ...call("tc-seq-approval", "updateTrigger", { enabled: true }),
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: undefined },
                usage
              }
            ]
          : [
              ...call("tc-seq-lookup", "lookupTrigger", {}),
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: undefined },
                usage
              }
            ];
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

function createSlowMockModel(
  delayMs: number,
  chunkCount: number,
  hold?: () => Promise<void>
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-slow",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream() {
      let chunkIndex = 0;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-slow" });
          await hold?.();
          for (let i = 0; i < chunkCount; i++) {
            await new Promise((r) => setTimeout(r, delayMs));
            chunkIndex++;
            controller.enqueue({
              type: "text-delta",
              id: "t-slow",
              delta: `chunk${chunkIndex} `
            });
          }
          controller.enqueue({ type: "text-end", id: "t-slow" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: chunkCount }
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Like createClientToolMockModel, but emits a complete `tool-call` chunk so the
// AI SDK will execute the tool server-side when it has an `execute` (the RPC
// `chat()` client-tool executor path, #1709). On the continuation step (after a
// tool result is in the prompt) it emits plain text.
function createExecutableClientToolMockModel(): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-executable-client-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      callCount++;
      const messages = (options as { prompt?: unknown[] }).prompt ?? [];
      const hasToolResult = messages.some(
        (m: unknown) =>
          typeof m === "object" &&
          m !== null &&
          (m as Record<string, unknown>).role === "tool"
      );

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });

          if (!hasToolResult && callCount === 1) {
            const input = JSON.stringify({ action: "do_thing" });
            controller.enqueue({
              type: "tool-input-start",
              id: "tc-client-1",
              toolName: "client_action"
            });
            controller.enqueue({
              type: "tool-input-delta",
              id: "tc-client-1",
              delta: input
            });
            controller.enqueue({ type: "tool-input-end", id: "tc-client-1" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "tc-client-1",
              toolName: "client_action",
              input
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-cont" });
            controller.enqueue({
              type: "text-delta",
              id: "t-cont",
              delta: "Continuation after tool"
            });
            controller.enqueue({ type: "text-end", id: "t-cont" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }

          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Emits a complete client-tool call (input-start/delta/end + tool-call) onto a
// stream controller. Shared by the parallel/multi-step executable mocks below.
function enqueueClientToolCall(
  controller: ReadableStreamDefaultController,
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>
): void {
  const json = JSON.stringify(input);
  controller.enqueue({ type: "tool-input-start", id: toolCallId, toolName });
  controller.enqueue({ type: "tool-input-delta", id: toolCallId, delta: json });
  controller.enqueue({ type: "tool-input-end", id: toolCallId });
  controller.enqueue({ type: "tool-call", toolCallId, toolName, input: json });
}

// Emits TWO client-tool calls in a single step, then text on the continuation.
// Exercises parallel server-side execution of caller-supplied client tools.
function createParallelExecutableClientToolMockModel(): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-parallel-executable-client-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream() {
      callCount++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (callCount === 1) {
            enqueueClientToolCall(controller, "tc-par-1", "client_action", {
              action: "first"
            });
            enqueueClientToolCall(controller, "tc-par-2", "client_action_2", {
              action: "second"
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-par" });
            controller.enqueue({
              type: "text-delta",
              id: "t-par",
              delta: "Continuation after parallel tools"
            });
            controller.enqueue({ type: "text-end", id: "t-par" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Emits a client-tool call on step 1, a DIFFERENT client-tool call on step 2
// (after the first result lands), then text on step 3. Exercises the executor
// being invoked across multiple sequential steps within one chat() turn.
function createMultiStepExecutableClientToolMockModel(): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-multistep-executable-client-tool",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream() {
      callCount++;
      const step = callCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (step === 1) {
            enqueueClientToolCall(controller, "tc-ms-1", "client_action", {
              action: "one"
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else if (step === 2) {
            enqueueClientToolCall(controller, "tc-ms-2", "client_action_2", {
              action: "two"
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            controller.enqueue({ type: "text-start", id: "t-ms" });
            controller.enqueue({
              type: "text-delta",
              id: "t-ms",
              delta: "Done after two steps"
            });
            controller.enqueue({ type: "text-end", id: "t-ms" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

export type PromptMessageForTest = { role: string; text: string };

function promptMessageForTest(message: unknown): PromptMessageForTest {
  const { role, content } = message as { role: string; content: unknown };
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part: { type?: string; text?: string }) =>
              part.type === "text" ? (part.text ?? "") : ""
            )
            .join("")
        : "";
  return { role, text };
}

function createTextOnlyMockModel(
  onPrompt?: (prompt: unknown[]) => void
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-text-only",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: Record<string, unknown>) {
      onPrompt?.(options.prompt as unknown[]);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({
            type: "text-delta",
            id: "t1",
            delta: "Hello"
          });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 5 }
          });
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

/**
 * Sums billed rows over a window of SQLite statements, the unit a Durable
 * Object is charged for. Mirrors the Sessions bench harness in `agents`: every
 * cursor's counters settle once it has been consumed, so the sum is taken
 * when the window closes.
 */
class BilledRowsForTest {
  #cursors: { readonly rowsWritten: number; readonly rowsRead: number }[] = [];
  #active = false;

  constructor(sql: SqlStorage) {
    const exec = sql.exec.bind(sql);
    (sql as { exec: SqlStorage["exec"] }).exec = ((
      query: string,
      ...params: unknown[]
    ) => {
      const cursor = exec(query, ...(params as never[]));
      if (this.#active) this.#cursors.push(cursor);
      return cursor;
      // SAFETY: the wrapper forwards every argument and the cursor unchanged.
    }) as SqlStorage["exec"];
  }

  start(): void {
    this.#cursors = [];
    this.#active = true;
  }

  stop(): { rowsRead: number; rowsWritten: number } {
    this.#active = false;
    let rowsRead = 0;
    let rowsWritten = 0;
    for (const cursor of this.#cursors) {
      rowsRead += cursor.rowsRead;
      rowsWritten += cursor.rowsWritten;
    }
    this.#cursors = [];
    return { rowsRead, rowsWritten };
  }
}

export type BilledRowsResult = { rowsRead: number; rowsWritten: number };

export class ThinkClientToolsAgent extends Think {
  readonly #billed = new BilledRowsForTest(this.ctx.storage.sql);
  private _useTextOnly = false;
  private _useSlowStream = false;
  private _useSlowClientToolStream = false;
  /** The slow reply calls the server tool that needs approval instead. */
  private _slowCallsApprovalTool = false;
  private _slowClientToolDelayMs = 30;
  private _slowClientToolGaps = 12;
  private _slowClientToolFinishReason: "tool-calls" | "stop" = "tool-calls";
  private _slowClientToolPromptTails: string[] = [];
  /** Holds the slow client-tool reply after its tool call until released. */
  private _slowClientToolStallsNext = false;
  private _slowClientToolStall: {
    promise: Promise<void>;
    release: () => void;
  } | null = null;
  private _slowClientToolHold: {
    promise: Promise<void>;
    release: () => void;
  } | null = null;
  private _textOnlyPrompts: unknown[][] = [];
  private _useMidStreamParallelToolStream = false;
  private _midStreamParallelGapMs = 40;
  private _midStreamParallelGapsBeforeSlow = 20;
  private _midStreamParallelGapsAfterSlow = 10;
  private _useServerApprovalTool = false;
  private _useSequentialApprovalTool = false;
  private _serverApprovalToolExecutions = 0;
  private _serverApprovalToolFails = false;
  private _useExecutableClientTool = false;
  private _useParallelExecutableClientTool = false;
  private _useMultiStepExecutableClientTool = false;
  private _slowDelayMs = 40;
  private _slowChunkCount = 4;
  private _responseLog: ChatResponseResult[] = [];
  private _lastTurnToolNames: string[] = [];
  private _stampMetadata = false;
  private _failContinuationBeforeStream = false;
  private _chatErrorLog: ChatErrorContext[] = [];
  private _useChainedClientTool = false;
  private _chainedModelCalls: number[] = [];
  private _chainedStreamLatch = new LatchForTest();
  private _continuationStartLatch: LatchForTest | null = null;
  private _continuationTurnCount = 0;
  private _coalesceArmHeld: { requested: boolean } | null = null;

  override onChatError(error: unknown, ctx: ChatErrorContext): unknown {
    this._chatErrorLog.push(ctx);
    return error;
  }

  private _recoveryAttemptForTest: Promise<void> | null = null;

  /**
   * Schedule a recovery continue for the latest reply and start its attempt,
   * which then waits for the chat to settle.
   */
  async startRecoveryContinueForTest(
    context: Record<string, unknown> = {}
  ): Promise<void> {
    const reply = this.messages.filter((m) => m.role === "assistant").at(-1);
    const incidentId = "inc-answered";
    await this.ctx.storage.put(`cf:chat-recovery:incident:${incidentId}`, {
      incidentId,
      requestId: "root-answered",
      recoveryRootRequestId: "root-answered",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });
    this._recoveryAttemptForTest = this._chatRecoveryContinueDetached({
      incidentId,
      originalRequestId: "root-answered",
      targetAssistantId: reply?.id,
      ...context
    });
  }

  /** Wait for that attempt and return what it left on the incident. */
  async finishRecoveryContinueForTest(): Promise<{
    status?: string;
    reason?: string;
  }> {
    await this._recoveryAttemptForTest;
    const incident = await this.ctx.storage.get<{
      status: string;
      reason?: string;
    }>("cf:chat-recovery:incident:inc-answered");
    return { status: incident?.status, reason: incident?.reason };
  }

  private _failNextContinuationBeforeStream = false;

  /** The next continuation turn's `beforeTurn` throws, once. */
  async failNextContinuationBeforeStreamForTest(): Promise<void> {
    this._failNextContinuationBeforeStream = true;
  }

  /**
   * Run a recovery continue whose payload names the tools and body of the
   * request that was interrupted. Returns the body the recovered turn ran
   * with and the stored body afterwards.
   */
  async runRecoveryContinueWithContextForTest(
    storedBody: Record<string, unknown>,
    lastBody: Record<string, unknown>
  ): Promise<{ ranWith: string; storedAfter: string }> {
    const internals = (
      this as unknown as {
        _turns: { lastBody: Record<string, unknown> | undefined };
      }
    )._turns;
    internals.lastBody = storedBody;
    await this.startRecoveryContinueForTest({
      lastBody,
      lastClientTools: null
    });
    await this._recoveryAttemptForTest;
    // JSON text: an RPC return type cannot carry `unknown` values.
    return {
      ranWith: JSON.stringify(this._turnBodies.at(-1) ?? null),
      storedAfter: JSON.stringify(internals.lastBody ?? null)
    };
  }

  async setFailContinuationBeforeStream(value: boolean): Promise<void> {
    this._failContinuationBeforeStream = value;
  }

  async getChatErrorLog(): Promise<ChatErrorContext[]> {
    return this._chatErrorLog;
  }

  private _turnBodies: Array<Record<string, unknown> | null> = [];

  /** The body each turn ran with, in the order the turns started. */
  async getTurnBodiesForTest(): Promise<Array<Record<string, unknown> | null>> {
    return this._turnBodies;
  }

  async saveMessagesForTest(text: string): Promise<string> {
    const result = await this.saveMessages([
      { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }
    ]);
    return result.status;
  }

  /** `saveMessages([])`: a new reply over the history as it stands. */
  async saveNoMessagesForTest(): Promise<string> {
    return (await this.saveMessages([])).status;
  }

  /** The tool calls and results of the server-approval model's last prompt. */
  async serverApprovalPromptCallsForTest(): Promise<string[]> {
    return lastServerApprovalPrompt.flatMap((message) => {
      const content = (message as { content?: unknown }).content;
      return Array.isArray(content)
        ? content.flatMap((part: { type?: string; toolCallId?: string }) =>
            part.type === "tool-call" || part.type === "tool-result"
              ? [`${part.type}:${part.toolCallId}`]
              : []
          )
        : [];
    });
  }

  private _returnTurnMessages = false;

  /** From now on `beforeTurn` returns the request's messages as it got them. */
  async returnMessagesFromBeforeTurnForTest(): Promise<void> {
    this._returnTurnMessages = true;
  }

  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    this._turnBodies.push(ctx.body ?? null);
    this._lastTurnToolNames = Object.keys(ctx.tools);
    if (ctx.continuation) this._continuationTurnCount++;
    if (ctx.continuation) await this._continuationStartLatch?.wait();
    if (ctx.continuation && this._failContinuationBeforeStream) {
      throw new Error("continuation failed before streaming");
    }
    if (ctx.continuation && this._failNextContinuationBeforeStream) {
      this._failNextContinuationBeforeStream = false;
      throw new Error("continuation failed before streaming");
    }
    if (this._returnTurnMessages) return { messages: ctx.messages };
    if (this._stampMetadata) {
      // Per-turn write path (`TurnConfig.messageMetadata`) for issue #1873.
      // `createdAt` on `start` and `source` on `finish` prove the two are
      // shallow-merged; `scope: "turn"` distinguishes this from the
      // instance-level writer below. `continued` shows `beforeTurn` resolved the
      // writer again for an auto-continuation turn.
      return {
        messageMetadata: ({ part }) => {
          if (part.type === "start") {
            return ctx.continuation
              ? { continued: true }
              : { createdAt: 1_700_000_000_000, scope: "turn" };
          }
          if (part.type === "finish") return { source: "server" };
          return undefined;
        }
      };
    }
  }

  private _chunkParts: string[] = [];

  override onChunk(ctx: ChunkContext): void {
    this._chunkParts.push(JSON.stringify(ctx.chunk));
  }

  /** Every part `onChunk` was given, as JSON. */
  async getChunkPartsForTest(): Promise<string[]> {
    return this._chunkParts;
  }

  async setMessageMetadataMode(value: boolean): Promise<void> {
    this._stampMetadata = value;
  }

  // Instance-level default writer (`this.messageMetadata`), which applies to
  // every turn without a `beforeTurn` override. `scope: "instance"` lets the
  // precedence test confirm the per-turn config wins when both are set.
  async setInstanceMessageMetadataMode(value: boolean): Promise<void> {
    this.messageMetadata = value
      ? ({ part }) =>
          part.type === "start"
            ? { createdAt: 1_600_000_000_000, scope: "instance" }
            : undefined
      : undefined;
  }

  async getLastTurnToolNames(): Promise<string[]> {
    return this._lastTurnToolNames;
  }

  private _responseHookGate: Promise<void> | undefined;
  private _releaseResponseHook: (() => void) | undefined;

  /** While set, `onChatResponse` does not return until it is cleared. */
  async setStallResponseHook(value: boolean): Promise<void> {
    if (value) {
      this._responseHookGate = new Promise((resolve) => {
        this._releaseResponseHook = resolve;
      });
      return;
    }
    this._releaseResponseHook?.();
    this._responseHookGate = undefined;
  }

  private _saveInFailedContinuationHook = false;
  private _failedContinuationHookError: string | null = null;
  private _saveOnFailedContinuation = 1;
  private _failedContinuationHooks = 0;

  /**
   * Make `onChatResponse` call `saveMessages` when a continuation failed,
   * which is only allowed once the failed turn has left the queue.
   */
  async setSaveMessagesInFailedContinuationHookForTest(
    value: boolean,
    onNthFailure = 1
  ): Promise<void> {
    this._saveInFailedContinuationHook = value;
    this._saveOnFailedContinuation = onNthFailure;
    this._failedContinuationHooks = 0;
  }

  async failedContinuationHookErrorForTest(): Promise<string | null> {
    return this._failedContinuationHookError;
  }

  private _responseConnections: Array<string | null> = [];

  /** The connection `getCurrentAgent()` named in each `onChatResponse`. */
  async getResponseConnectionsForTest(): Promise<Array<string | null>> {
    return this._responseConnections;
  }

  private _slowStoppedResponseMs = 0;

  /** `onChatResponse` takes this long for a turn that was stopped. */
  async slowStoppedResponseForTest(ms: number): Promise<void> {
    this._slowStoppedResponseMs = ms;
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    this._responseLog.push(result);
    if (this._slowStoppedResponseMs > 0 && result.status === "aborted") {
      await new Promise((resolve) =>
        setTimeout(resolve, this._slowStoppedResponseMs)
      );
    }
    this._responseConnections.push(getCurrentAgent().connection?.id ?? null);
    if (
      this._saveInFailedContinuationHook &&
      result.continuation &&
      result.status === "error" &&
      ++this._failedContinuationHooks === this._saveOnFailedContinuation
    ) {
      this._saveInFailedContinuationHook = false;
      this._failContinuationBeforeStream = false;
      try {
        await this.saveMessages([
          {
            id: crypto.randomUUID(),
            role: "user",
            parts: [{ type: "text", text: "after the failure" }]
          }
        ]);
      } catch (error) {
        this._failedContinuationHookError =
          error instanceof Error ? error.message : String(error);
      }
    }
    await this._responseHookGate;
  }

  async getResponseLog(): Promise<ChatResponseResult[]> {
    return this._responseLog;
  }

  // Drive a directly-invoked `chat()` (e.g. a caller passing `onClientToolCall`
  // over RPC) through the executable client-tool mock.
  async enableExecutableClientToolForTest(): Promise<void> {
    this._useExecutableClientTool = true;
  }

  /**
   * Clear the chat while the next reply's pending response hook is being
   * recorded, between the reset check and the reply's write.
   */
  async clearDuringNextReplyStoreForTest(): Promise<void> {
    const self = this as unknown as {
      _rememberPendingResponseHook(result: unknown): Promise<void>;
    };
    const original = self._rememberPendingResponseHook.bind(this);
    self._rememberPendingResponseHook = async (result) => {
      self._rememberPendingResponseHook = original;
      await original(result);
      await this.clearMessages();
    };
  }

  private _failNextModelCallInStream = false;

  /** The next model call fails inside its stream, as a provider 500 does. */
  async failNextModelCallInStreamForTest(): Promise<void> {
    this._failNextModelCallInStream = true;
  }

  getModel(): LanguageModel {
    if (this._failNextModelCallInStream) {
      this._failNextModelCallInStream = false;
      return {
        specificationVersion: "v3",
        provider: "test",
        modelId: "mock-failing",
        supportedUrls: {},
        doGenerate() {
          throw new Error("doGenerate not implemented");
        },
        doStream() {
          return Promise.reject(new Error("provider rejected the request"));
        }
      } as LanguageModel;
    }
    if (this._useChainedClientTool)
      return createChainedClientToolModel({
        holdSecondCall: () => this._chainedStreamLatch.wait(),
        onCall: (toolResultCount) =>
          this._chainedModelCalls.push(toolResultCount)
      });
    if (this._useParallelExecutableClientTool)
      return createParallelExecutableClientToolMockModel();
    if (this._useMultiStepExecutableClientTool)
      return createMultiStepExecutableClientToolMockModel();
    if (this._useExecutableClientTool)
      return createExecutableClientToolMockModel();
    if (this._useSlowStream)
      return createSlowMockModel(
        this._slowDelayMs,
        this._slowChunkCount,
        this._slowStreamHold ? () => this._slowStreamHold!.wait() : undefined
      );
    if (this._useSlowClientToolStream) {
      // The call after the stalled one lets the abandoned stream end.
      this._slowClientToolStall?.release();
      this._slowClientToolStall = null;
      if (this._slowClientToolStallsNext) {
        this._slowClientToolStallsNext = false;
        let release!: () => void;
        const promise = new Promise<void>((resolve) => (release = resolve));
        this._slowClientToolStall = { promise, release };
      }
      const stall = this._slowClientToolStall?.promise;
      return createSlowClientToolMockModel(
        this._slowClientToolDelayMs,
        this._slowClientToolGaps,
        this._slowClientToolFinishReason,
        (prompt) => {
          const last = prompt.at(-1) as { role?: string } | undefined;
          this._slowClientToolPromptTails.push(last?.role ?? "");
        },
        () => stall ?? this._slowClientToolHold?.promise ?? Promise.resolve(),
        this._slowCallsApprovalTool
          ? { toolName: "updateTrigger", input: { enabled: true } }
          : undefined
      );
    }
    if (this._useMidStreamParallelToolStream)
      return createMidStreamParallelToolModel(
        this._midStreamParallelGapMs,
        this._midStreamParallelGapsBeforeSlow,
        this._midStreamParallelGapsAfterSlow
      );
    if (this._useTextOnly)
      return createTextOnlyMockModel((prompt) => {
        this._textOnlyPrompts.push(prompt);
      });
    if (this._useSequentialApprovalTool)
      return createSequentialApprovalMockModel();
    if (this._useServerApprovalTool) return createServerApprovalToolMockModel();
    return createClientToolMockModel();
  }

  override getTools(): ToolSet {
    if (this._useSequentialApprovalTool) {
      return {
        lookupTrigger: tool({
          description: "Read the trigger",
          inputSchema: z.object({}),
          execute: async () => ({ enabled: false })
        }),
        ...this._serverApprovalTools()
      };
    }
    if (this._useDeclaredClientTool) {
      // Declared on the server with no `execute`: a client answers it, and
      // never sends its schema.
      return {
        askUser: tool({
          description: "Ask the user a question",
          inputSchema: z.object({ question: z.string() })
        })
      };
    }
    if (!this._useServerApprovalTool) return {};
    return this._serverApprovalTools();
  }

  private _serverApprovalTools(): ToolSet {
    return {
      updateTrigger: tool({
        description: "Enable or disable a trigger",
        inputSchema: z.object({ enabled: z.boolean() }),
        needsApproval: true,
        execute: async ({ enabled }: { enabled: boolean }) => {
          this._serverApprovalToolExecutions++;
          if (this._serverApprovalToolFails) {
            throw new Error("Trigger update failed");
          }
          return { enabled };
        },
        // Shows the model what its own executor returned.
        toModelOutput: ({ output }) => ({
          type: "text",
          value: (output as { enabled: boolean }).enabled ? "on" : "off"
        })
      })
    };
  }

  getSystemPrompt(): string {
    return "You are a test assistant with client tools.";
  }

  async setTextOnlyMode(value: boolean): Promise<void> {
    this._useTextOnly = value;
  }

  /** The prompt of each text-only model call. */
  async getTextOnlyPromptsForTest(): Promise<unknown[][]> {
    return this._textOnlyPrompts;
  }

  /** Each text-only model call's prompt as role/text pairs, oldest first. */
  async getTextOnlyPromptTextsForTest(): Promise<PromptMessageForTest[][]> {
    return this._textOnlyPrompts.map((prompt) =>
      prompt.map(promptMessageForTest)
    );
  }

  private _streamParents: Array<string | null> = [];

  /** The type of every socket message this agent has finished handling. */
  private readonly _handledMessageTypes: string[] = [];

  /** The type of every socket message that has reached this agent. */
  private readonly _receivedMessageTypes: string[] = [];

  private _interactionApplyHold: LatchForTest | null = null;

  /** Hold the next client tool result or approval before it is applied. */
  holdNextInteractionApplyForTest(): void {
    this._interactionApplyHold = new LatchForTest();
  }

  /** Whether an apply is held by {@link holdNextInteractionApplyForTest}. */
  interactionApplyHeldForTest(): boolean {
    return this._interactionApplyHold?.isWaiting ?? false;
  }

  releaseInteractionApplyForTest(): void {
    this._interactionApplyHold?.open();
    this._interactionApplyHold = null;
  }

  /**
   * Whether a client tool result or approval is queued or being applied. The
   * chat protocol starts the apply without awaiting it, so a handled message
   * can still have its apply to come.
   */
  /** End this isolate, as an eviction does; the next call starts a new one. */
  resetIsolateForTest(): void {
    this.ctx.abort("test reset");
  }

  /** `hasPendingInteraction()`, the protected check `waitUntilStable` uses. */
  waitsOnClientForTest(): boolean {
    return this.hasPendingInteraction();
  }

  /**
   * Whether this agent has chat-turn state the readers below can look at:
   * the class's own (`_turns`), or what the harness-backed Think's harness
   * holds for the chat (`harness.chatActivity`). Where there is neither, each reader
   * throws, so a test cannot take "nothing read" for "nothing there".
   */
  readsClassStateForTest(): boolean {
    return this["_turns"] !== undefined || this.#shellWaits() !== undefined;
  }

  /**
   * What the harness-backed Think tells a test about work that is still to
   * come: an answer being applied, the continuation that is running or
   * accepted and not yet started, and a batch whose continuation waits on
   * an unanswered sibling.
   */
  #shellWaits():
    | {
        applying: boolean;
        continuationRequestId: string | null;
        parked: boolean;
      }
    | undefined {
    // SAFETY: only the harness-backed Think has `harness`; the class has none.
    const harness = (
      this as unknown as {
        harness?: {
          session(): { id: string };
          chatActivity(session: string): {
            continuation: string | null;
            continueRequests: number;
            answering: number;
          };
        };
      }
    ).harness;
    if (harness === undefined) return undefined;
    const activity = harness.chatActivity(harness.session().id);
    return {
      applying: activity.answering > 0,
      continuationRequestId: activity.continuation,
      parked: activity.continueRequests > 0 && activity.continuation === null
    };
  }

  #unreadable(reader: string): never {
    throw new Error(
      `${reader} reads the class's turn state, which the harness-backed Think does not have`
    );
  }

  #classTurns<T>(): T | undefined {
    return this["_turns"] as unknown as T | undefined;
  }

  hasPendingInteractionForTest(): boolean {
    const turns = this.#classTurns<{ pendingInteraction: unknown }>();
    if (turns) return (turns.pendingInteraction ?? null) !== null;
    return (
      this.#shellWaits() ?? this.#unreadable("hasPendingInteractionForTest")
    ).applying;
  }

  /** How many socket messages of `type` have reached the agent. */
  receivedMessageCountForTest(type: string): number {
    return this._receivedMessageTypes.filter((received) => received === type)
      .length;
  }

  /** How many chat turns wait in the queue (pending runs on the chat lane). */
  async queuedChatTurnsForTest(): Promise<number> {
    const definition = (this.constructor as typeof Think).CHAT_FIBER_NAME;
    return (await this.tasks.list({ definition, status: "pending" })).length;
  }

  /** How many socket messages of `type` the agent has finished handling. */
  handledMessageCountForTest(type: string): number {
    return this._handledMessageTypes.filter((handled) => handled === type)
      .length;
  }

  // Think installs its chat protocol handler at start, before this hook, so
  // the wrapper here sees every message, the protocol's included.
  override onStart(): void {
    const handle = this.onMessage;
    const typeOf = (message: unknown): string | undefined => {
      if (typeof message !== "string") return undefined;
      try {
        const { type } = JSON.parse(message) as { type?: unknown };
        return typeof type === "string" ? type : undefined;
      } catch {
        // Not JSON: nothing to record.
        return undefined;
      }
    };
    this.onMessage = async (connection, message) => {
      const type = typeOf(message);
      if (type !== undefined) this._receivedMessageTypes.push(type);
      await handle.call(this, connection, message);
      if (type !== undefined) this._handledMessageTypes.push(type);
    };
  }

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Every reply's stream starts here (`pumpReply`). Only this Think has
    // reply streams; on the harness-backed Think (`pnpm test:harness`) the
    // agent still constructs, `getStreamParentsForTest` stays empty, and only
    // the test that reads it fails there.
    const streams = this["_replyStreams"] as
      | ThinkClientToolsAgent["_replyStreams"]
      | undefined;
    if (!streams) return;
    const start = streams.start.bind(streams);
    streams.start = (requestId, options) => {
      const streamId = start(requestId, options);
      this._streamParents.push(
        this["_replyStreams"].getStreamParentMessageId(streamId)
      );
      return streamId;
    };
  }

  /** The parent message each chat stream recorded when it started. */
  async getStreamParentsForTest(): Promise<Array<string | null>> {
    if (this["_replyStreams"] === undefined) {
      throw new Error(
        "getStreamParentsForTest reads the class's reply streams, which the harness-backed Think does not have"
      );
    }
    return this._streamParents;
  }

  async setServerApprovalToolMode(value: boolean): Promise<void> {
    this._useServerApprovalTool = value;
  }

  async setSequentialApprovalToolMode(value: boolean): Promise<void> {
    this._useSequentialApprovalTool = value;
  }

  async getServerApprovalToolExecutions(): Promise<number> {
    return this._serverApprovalToolExecutions;
  }

  async setServerApprovalToolFailure(value: boolean): Promise<void> {
    this._serverApprovalToolFails = value;
  }

  private _slowStreamHold: LatchForTest | null = null;

  /** Hold slow streams before their first chunk until released. */
  async holdSlowStreamForTest(): Promise<void> {
    this._slowStreamHold = new LatchForTest();
  }

  async releaseSlowStreamForTest(): Promise<void> {
    this._slowStreamHold?.open();
  }

  async setSlowStreamMode(
    enabled: boolean,
    delayMs?: number,
    chunkCount?: number
  ): Promise<void> {
    this._useSlowStream = enabled;
    if (delayMs !== undefined) this._slowDelayMs = delayMs;
    if (chunkCount !== undefined) this._slowChunkCount = chunkCount;
  }

  async setSlowClientToolStreamMode(
    enabled: boolean,
    delayMs?: number,
    trailingGaps?: number,
    finishReason?: "tool-calls" | "stop"
  ): Promise<void> {
    this._useSlowClientToolStream = enabled;
    if (delayMs !== undefined) this._slowClientToolDelayMs = delayMs;
    if (trailingGaps !== undefined) this._slowClientToolGaps = trailingGaps;
    if (finishReason !== undefined) {
      this._slowClientToolFinishReason = finishReason;
    }
  }

  /**
   * The slow reply calls `updateTrigger`, the server tool that needs the
   * user's approval, and holds its stream open after the call like the
   * client tool's.
   */
  async setSlowApprovalToolStreamMode(): Promise<void> {
    this._useSlowClientToolStream = true;
    this._slowCallsApprovalTool = true;
    this._useServerApprovalTool = true;
  }

  /**
   * The next slow client-tool reply sends nothing more after its tool call:
   * with the stall watchdog at `timeoutMs` the turn is treated as
   * interrupted and recovered. The model calls after it are not stalled.
   */
  async stallSlowClientToolStreamOnceForTest(timeoutMs = 50): Promise<void> {
    this._useSlowClientToolStream = true;
    this._slowClientToolDelayMs = 5;
    this._slowClientToolStallsNext = true;
    this.chatStreamStallTimeoutMs = timeoutMs;
  }

  /** Hold the slow client-tool reply open after its tool call. */
  async holdSlowClientToolStreamForTest(): Promise<void> {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => (release = resolve));
    this._slowClientToolHold = { promise, release };
  }

  async releaseSlowClientToolStreamForTest(): Promise<void> {
    this._slowClientToolHold?.release();
    this._slowClientToolHold = null;
  }

  /** Role of the last prompt message of each slow client-tool model call. */
  async getSlowClientToolPromptTailsForTest(): Promise<string[]> {
    return this._slowClientToolPromptTails;
  }

  async setMidStreamParallelToolMode(
    enabled: boolean,
    gapMs?: number,
    gapsBeforeSlow?: number,
    gapsAfterSlow?: number
  ): Promise<void> {
    this._useMidStreamParallelToolStream = enabled;
    if (gapMs !== undefined) this._midStreamParallelGapMs = gapMs;
    if (gapsBeforeSlow !== undefined)
      this._midStreamParallelGapsBeforeSlow = gapsBeforeSlow;
    if (gapsAfterSlow !== undefined)
      this._midStreamParallelGapsAfterSlow = gapsAfterSlow;
  }

  /**
   * The state of a tool part in the in-flight streaming accumulator, or
   * undefined if no stream is active or the call isn't present yet. Lets a
   * test deterministically wait until the streaming turn has exposed a tool
   * call (so it can send the result mid-stream) instead of racing on timing.
   */
  async streamingToolCallState(
    toolCallId: string
  ): Promise<string | undefined> {
    const acc = this["_turns"].liveReply?.accumulator as
      | { parts: Array<Record<string, unknown>> }
      | undefined;
    if (!acc) return undefined;
    const part = acc.parts.find((p) => p.toolCallId === toolCallId);
    return part?.state as string | undefined;
  }

  /**
   * Deterministic reproduction of the #1649 "result arrives before persist"
   * race without depending on stream timing: a client tool call lives ONLY in
   * the in-flight accumulator (not yet persisted), a tool result is applied,
   * then the stream's end-of-stream persist runs. Returns the persisted state
   * so the test can assert the result survived (`output-available`) rather than
   * being dropped and later repaired (`input-available` → errored).
   */
  async simulateMidStreamClientToolResult(opts: {
    toolCallId: string;
    output: string;
  }): Promise<{ state: string; output: string }> {
    const internal = this as unknown as {
      _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      _persistAssistantMessage(msg: UIMessage): Promise<void>;
    };

    const accumulator = new StreamAccumulator({
      messageId: crypto.randomUUID(),
      existingParts: [
        {
          type: "tool-client_action",
          toolCallId: opts.toolCallId,
          toolName: "client_action",
          state: "input-available",
          input: { action: "do_thing" }
        } as unknown as UIMessage["parts"][number]
      ]
    });

    // The assistant message exists ONLY in the accumulator — a storage read
    // would not find it (mirrors a turn mid-stream, before persist).
    this["_turns"].liveReply = new LiveReply("mid-stream", accumulator);
    // A client tool result arrives over the WebSocket while the stream is open.
    await internal._applyToolUpdateToMessages(
      toolResultUpdate(opts.toolCallId, opts.output)
    );
    // The stream ends and persists the accumulated message.
    await internal._persistAssistantMessage(accumulator.toMessage());
    this["_turns"].liveReply = null;

    const messages = (await this.getMessages()) as UIMessage[];
    const part = messages
      .flatMap((m) => m.parts as Array<Record<string, unknown>>)
      .find((p) => p.toolCallId === opts.toolCallId);
    return {
      state: (part?.state as string) ?? "missing",
      output: (part?.output as string) ?? ""
    };
  }

  /**
   * Same mid-stream race as {@link simulateMidStreamClientToolResult}, but for
   * an approval response: an `approval-requested` part lives only in the
   * in-flight accumulator when the approval arrives. Confirms the fix covers
   * the approval path (shared `_applyToolUpdateToMessages`), not just results.
   */
  async simulateMidStreamClientToolApproval(opts: {
    toolCallId: string;
    approved: boolean;
  }): Promise<{ state: string }> {
    const internal = this as unknown as {
      _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      _persistAssistantMessage(msg: UIMessage): Promise<void>;
    };

    const accumulator = new StreamAccumulator({
      messageId: crypto.randomUUID(),
      existingParts: [
        {
          type: "tool-client_action",
          toolCallId: opts.toolCallId,
          toolName: "client_action",
          state: "approval-requested",
          input: { action: "do_thing" }
        } as unknown as UIMessage["parts"][number]
      ]
    });

    this["_turns"].liveReply = new LiveReply("mid-stream", accumulator);
    await internal._applyToolUpdateToMessages(
      toolApprovalUpdate(opts.toolCallId, opts.approved)
    );
    await internal._persistAssistantMessage(accumulator.toMessage());
    this["_turns"].liveReply = null;

    const messages = (await this.getMessages()) as UIMessage[];
    const part = messages
      .flatMap((m) => m.parts as Array<Record<string, unknown>>)
      .find((p) => p.toolCallId === opts.toolCallId);
    return { state: (part?.state as string) ?? "missing" };
  }

  async getCapturedClientTools(): Promise<ClientToolSchema[] | undefined> {
    return (
      this as unknown as {
        _turns: { lastClientTools: ClientToolSchema[] | undefined };
      }
    )._turns.lastClientTools;
  }

  /**
   * Recovery-classification probe (#1709). Seeds a persisted assistant message
   * holding a `client_action` tool part stuck at `input-available` — the orphan
   * an eviction leaves when the model emitted the call but `execute` never
   * finished. Returns whether recovery would treat it as a pending CLIENT
   * interaction (park forever, waiting for an SPA replay) vs a recoverable
   * orphan (repaired by `continueLastTurn`). When `polluteRegistry` is set it
   * first writes the tool name into `_lastClientTools`, simulating the (wrong)
   * behavior of persisting RPC client tools — proving the registry is the lever.
   */
  async probeClientToolOrphanPending(opts: {
    polluteRegistry: boolean;
  }): Promise<boolean> {
    const internal = this as unknown as {
      _turns: { lastClientTools: ClientToolSchema[] | undefined };
      _persistAssistantMessage: (msg: UIMessage) => Promise<void>;
      _settleInterruptedReply: (msg: UIMessage) => UIMessage;
      hasPendingInteraction: () => boolean;
    };

    if (opts.polluteRegistry) {
      internal._turns.lastClientTools = [
        { name: "client_action", description: "A client tool" }
      ];
    } else {
      internal._turns.lastClientTools = undefined;
    }

    // The reply was cut off, so it is stored the way a cut-off reply is:
    // with the calls no client is known to own settled.
    await internal._persistAssistantMessage(
      internal._settleInterruptedReply({
        id: crypto.randomUUID(),
        role: "assistant",
        parts: [
          {
            type: "tool-client_action",
            toolCallId: "tc-orphan-1",
            toolName: "client_action",
            state: "input-available",
            input: { action: "do_thing" }
          } as unknown as UIMessage["parts"][number]
        ]
      })
    );

    return internal.hasPendingInteraction();
  }

  // Demonstrates the `repairInterruptedToolPart` override: a client-resolved
  // `ask_user` (a question with no server execute) is preserved as a text part
  // carrying the prompt rather than flipped to a generic errored tool result.
  protected override repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number] {
    const record = part as Record<string, unknown>;
    // An app's override that fails on a part it did not expect.
    if (record.type === "tool-throwing_repair") {
      throw new Error("repairInterruptedToolPart failed");
    }
    if (record.type === "tool-ask_user") {
      const input = record.input as { prompt?: unknown } | undefined;
      const prompt = typeof input?.prompt === "string" ? input.prompt : "";
      if (prompt) {
        return { type: "text", text: prompt } as UIMessage["parts"][number];
      }
    }
    return super.repairInterruptedToolPart(part);
  }

  /** The before-turn repair on `messages`, storing and reporting nothing. */
  async repairToolTranscriptPartsForTest(
    messages: UIMessage[]
  ): Promise<UIMessage[]> {
    const internal = this as unknown as {
      _turnIsContinuation: boolean;
      _turns: {
        settleBeforeTurn(
          messages: UIMessage[],
          options: {
            continuation: boolean;
            repairPart: (
              part: UIMessage["parts"][number]
            ) => UIMessage["parts"][number];
          },
          sink: { persist(): Promise<void>; emitRepaired(): void }
        ): Promise<{ messages: UIMessage[] }>;
      };
    };
    const repaired = await internal._turns.settleBeforeTurn(
      messages,
      {
        continuation: internal._turnIsContinuation,
        repairPart: (part) => this.repairInterruptedToolPart(part)
      },
      { persist: async () => {}, emitRepaired: () => {} }
    );
    return repaired.messages;
  }

  /**
   * Build a model request as a continuation turn would, without going
   * through a continuation entry point. Returns the error it throws.
   */
  async assembleAsContinuationForTest(): Promise<string | null> {
    const internal = this as unknown as {
      _turnIsContinuation: boolean;
      _assembleModelMessages(tools: Record<string, never>): Promise<unknown>;
    };
    internal._turnIsContinuation = true;
    try {
      await internal._assembleModelMessages({});
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The harness-backed Think has no such method: its stub's error is
      // not the refusal this is asked for.
      if (message.includes("not supported by the harness-backed Think")) {
        throw error;
      }
      return message;
    } finally {
      internal._turnIsContinuation = false;
    }
  }

  /** The stored state of a tool call, or `missing`. */
  async probeToolPartStateForTest(opts: {
    toolCallId: string;
  }): Promise<{ state: string; errorText?: string }> {
    const messages = (await this.getMessages()) as UIMessage[];
    const part = messages
      .flatMap((m) => m.parts as Array<Record<string, unknown>>)
      .find((p) => p.toolCallId === opts.toolCallId);
    return {
      state: (part?.state as string) ?? "missing",
      ...(typeof part?.errorText === "string" && { errorText: part.errorText })
    };
  }

  /** Run `continueLastTurn` and wait for the continuation turn to end. */
  async continueLastTurnForTest(): Promise<{
    requestId: string;
    status: string;
    reason?: string;
  }> {
    const { requestId, status, reason } = await this.continueLastTurn();
    return { requestId, status, ...(reason !== undefined && { reason }) };
  }

  /** Append a message with no turn, as an app's status message is. */
  async appendNoteForTest(text: string): Promise<UIMessage> {
    return this.appendMessageToHistory({
      id: `note-${crypto.randomUUID()}`,
      role: "assistant",
      parts: [{ type: "text", text }]
    });
  }

  async persistToolCallMessage(messages: UIMessage[]): Promise<void> {
    for (const msg of messages) {
      await this.session.appendMessage(msg);
    }
  }

  /**
   * Persist a `transcript`-message conversation of small text messages, with
   * the assistant message two before the leaf owning the client tool call
   * `tc-measure` (where an approved tool's result landing in a continuation
   * would find its owner), and leave the live cache current.
   */
  private async _seedMeasuredTranscript(transcript: number): Promise<string> {
    const ownerId = `m-${transcript - 3}`;
    for (let i = 0; i < transcript; i++) {
      const id = `m-${i}`;
      await this.session.appendMessage(
        id === ownerId
          ? ({
              id,
              role: "assistant",
              parts: [
                {
                  type: "tool-client_action",
                  toolCallId: "tc-measure",
                  toolName: "client_action",
                  state: "input-available",
                  input: { action: "measure" }
                }
              ]
            } as unknown as UIMessage)
          : {
              id,
              role: i % 2 === 0 ? "user" : "assistant",
              parts: [{ type: "text", text: `${i} ${"x".repeat(120)}` }]
            }
      );
    }
    await this.syncMessagesFromStorage();
    return ownerId;
  }

  /**
   * Billed rows for one client tool result applied to a persisted message on
   * a transcript `transcript` messages long. Read from the same transcript
   * at two lengths, the counts must match: the apply resolves its one target
   * row from memory and reads that row alone.
   */
  async measureToolUpdateRowsForTest(
    transcript: number
  ): Promise<
    BilledRowsResult & { state: string | undefined; cacheCoversPath: boolean }
  > {
    const ownerId = await this._seedMeasuredTranscript(transcript);
    const internal = this as unknown as {
      _applyToolUpdateToMessages(update: ToolPartUpdate): Promise<unknown>;
      _cfTranscript: { coversActivePath: boolean };
    };
    this.#billed.start();
    await internal._applyToolUpdateToMessages(
      toolResultUpdate("tc-measure", "measured")
    );
    const billed = this.#billed.stop();
    const stored = await this.session.getMessage(ownerId);
    const part = stored?.parts.find(
      (candidate) =>
        (candidate as { toolCallId?: string }).toolCallId === "tc-measure"
    ) as { state?: string } | undefined;
    return {
      ...billed,
      state: part?.state,
      cacheCoversPath: internal._cfTranscript.coversActivePath
    };
  }

  /**
   * Billed rows for a turn start whose client echoes the whole server
   * transcript plus one new user message — the shape every `useAgentChat`
   * request has. Only the new message may touch storage.
   */
  async measureTurnStartRowsForTest(
    transcript: number
  ): Promise<BilledRowsResult & { persisted: boolean; cached: number }> {
    await this._seedMeasuredTranscript(transcript);
    const internal = this as unknown as {
      _reconcileAndPersistIncoming(
        incoming: UIMessage[],
        options: {
          requestId: string;
          isRegeneration: boolean;
          isCurrent: () => boolean;
        }
      ): Promise<{ branchParentId: string | undefined } | null>;
    };
    const echoed = this.messages.map(
      (message) => JSON.parse(JSON.stringify(message)) as UIMessage
    );
    const incoming: UIMessage[] = [
      ...echoed,
      { id: "new-user", role: "user", parts: [{ type: "text", text: "next" }] }
    ];
    this.#billed.start();
    const result = await internal._reconcileAndPersistIncoming(incoming, {
      requestId: "measure",
      isRegeneration: false,
      isCurrent: () => true
    });
    const billed = this.#billed.stop();
    return {
      ...billed,
      persisted: result !== null,
      cached: this.messages.length
    };
  }

  /**
   * Drives two overlapping read-modify-write applies through the
   * interaction-apply queue (#1649). Each apply reads a shared counter, yields
   * across an async gap, then writes `read + 1`. Without serialization both
   * read 0 before either writes, so the result is 1 (one update clobbered).
   * With serialization the second apply waits for the first, yielding 2.
   * Returns the final counter value.
   */
  async testInteractionApplySerialization(): Promise<number> {
    let shared = 0;
    const rmw = (gapMs: number) => async () => {
      const read = shared;
      await new Promise((resolve) => setTimeout(resolve, gapMs));
      shared = read + 1;
    };
    // First apply takes the longer gap so a second, un-serialized apply would
    // read + write the stale value before the first commits.
    const first = this._enqueueInteractionApply(rmw(30));
    const second = this._enqueueInteractionApply(rmw(0));
    await Promise.all([first, second]);
    return shared;
  }

  async getBranches(messageId: string): Promise<UIMessage[]> {
    return (await this.session.getBranches(messageId)) as UIMessage[];
  }

  async setMessageConcurrency(concurrency: MessageConcurrency): Promise<void> {
    this.messageConcurrency = concurrency;
  }

  isChatTurnActiveForTest(): boolean {
    const queue = (this as unknown as { _turnQueue?: { isActive: boolean } })
      ._turnQueue;
    // The harness-backed Think (`pnpm test:harness`) has no turn queue; its
    // running turn is the public `activeTurn`.
    if (!queue) return this.activeTurn !== undefined;
    return queue.isActive;
  }

  private _interactionAppliesSeen = 0;

  /**
   * Counts every apply, as a subclass that wraps applies would see them, and
   * holds one when a test asked ({@link holdNextInteractionApplyForTest}).
   */
  protected override _enqueueInteractionApply(
    apply: () => Promise<void>
  ): Promise<boolean> {
    this._interactionAppliesSeen++;
    const hold = this._interactionApplyHold;
    return super._enqueueInteractionApply(async () => {
      await hold?.wait();
      await apply();
    });
  }

  async getInteractionAppliesSeenForTest(): Promise<number> {
    return this._interactionAppliesSeen;
  }

  private _useDeclaredClientTool = false;

  async setDeclaredClientToolForTest(value: boolean): Promise<void> {
    this._useDeclaredClientTool = value;
  }

  waitUntilStableForTest(options?: { timeout?: number }): Promise<boolean> {
    return this.waitUntilStable(options);
  }

  async clearResponseLog(): Promise<void> {
    this._responseLog.length = 0;
  }

  // ── Chained client tools (#2443) ──

  async setChainedClientToolMode(value: boolean): Promise<void> {
    this._useChainedClientTool = value;
    this._chainedModelCalls = [];
    this._chainedStreamLatch = new LatchForTest();
  }

  /** Tool results in the prompt of each chained model call. */
  async getChainedModelCallsForTest(): Promise<number[]> {
    return this._chainedModelCalls;
  }

  async isChainedStreamHeldForTest(): Promise<boolean> {
    return this._chainedStreamLatch.isWaiting;
  }

  async releaseChainedStreamForTest(): Promise<void> {
    this._chainedStreamLatch.open();
  }

  /** Park continuation turns in `beforeTurn`, before their stream starts. */
  private _releaseHeldTurnQueue: (() => void) | null = null;

  /** Put a turn that does nothing at the front of the queue until released. */
  async holdTurnQueueForTest(): Promise<void> {
    const held = new Promise<void>((resolve) => {
      this._releaseHeldTurnQueue = resolve;
    });
    void (
      this as unknown as {
        _turnQueue: {
          enqueue(id: string, fn: () => Promise<void>): Promise<unknown>;
        };
      }
    )._turnQueue.enqueue("held-for-test", () => held);
  }

  async releaseTurnQueueForTest(): Promise<void> {
    this._releaseHeldTurnQueue?.();
    this._releaseHeldTurnQueue = null;
  }

  /** The continuation whose stream comes next: running, else scheduled. */
  async pendingContinuationRequestIdForTest(): Promise<string | null> {
    const turns = this.#classTurns<{
      continuation: {
        running: { requestId: string } | null;
        pending: { requestId: string } | null;
      };
    }>();
    if (turns) {
      const { continuation } = turns;
      return (continuation.running ?? continuation.pending)?.requestId ?? null;
    }
    return (
      this.#shellWaits() ??
      this.#unreadable("pendingContinuationRequestIdForTest")
    ).continuationRequestId;
  }

  /** How many continuation turns reached `beforeTurn`. */
  async continuationTurnCountForTest(): Promise<number> {
    return this._continuationTurnCount;
  }

  async holdContinuationStartForTest(): Promise<void> {
    this._continuationStartLatch = new LatchForTest();
  }

  /**
   * Hold the end-of-turn store of the next reply open, after the reply was
   * built and before it is written, until released. Stands in for any await
   * in that window that lets a tool result in.
   */
  async holdReplyStoreForTest(): Promise<void> {
    const latch = new LatchForTest();
    this._replyStoreLatch = latch;
    const internal = this as unknown as {
      _rememberPendingResponseHook(result: unknown): Promise<void>;
    };
    const original = internal._rememberPendingResponseHook;
    internal._rememberPendingResponseHook = async (result: unknown) => {
      internal._rememberPendingResponseHook = original;
      await latch.wait();
      return original.call(this, result);
    };
  }

  async isReplyStoreHeldForTest(): Promise<boolean> {
    return this._replyStoreLatch?.isWaiting ?? false;
  }

  async releaseReplyStoreForTest(): Promise<void> {
    this._replyStoreLatch?.open();
  }

  private _replyStoreLatch: LatchForTest | undefined;

  async isContinuationStartHeldForTest(): Promise<boolean> {
    return this._continuationStartLatch?.isWaiting ?? false;
  }

  async releaseContinuationStartForTest(): Promise<void> {
    this._continuationStartLatch?.open();
  }

  /**
   * Stop the 50ms coalesce timer from arming until released, so a test can
   * order "the turn settles" before "the timer fires" without racing it.
   */
  async holdCoalesceTimerForTest(): Promise<void> {
    const held = { requested: false };
    this._coalesceArmHeld = held;
    this["_turns"].armCoalesce = () => {
      held.requested = true;
    };
  }

  async releaseCoalesceTimerForTest(): Promise<void> {
    const turns = this["_turns"];
    delete (turns as { armCoalesce?: unknown }).armCoalesce;
    if (this._coalesceArmHeld?.requested) turns.armCoalesce();
    this._coalesceArmHeld = null;
  }

  async getContinuationSlotsForTest(): Promise<{
    pending: boolean;
    next: boolean;
  }> {
    const continuation = this["_turns"].continuation;
    return {
      pending: continuation.pending !== null || continuation.running !== null,
      next: continuation.pending !== null && continuation.running !== null
    };
  }

  /**
   * Snapshot the event-driven barrier's in-memory state (#1650). Lets a test
   * assert that an orphaned batch (a sibling result that never arrives, e.g. the
   * client disconnected mid-batch) leaves the continuation pending in memory but
   * does NOT pin the isolate: no drain in progress (`barrierActive` false) and no
   * armed coalesce timer (`timerArmed` false). The pending stays so the next
   * result — if it ever comes — can complete the batch.
   */
  /**
   * Whether an incomplete parallel batch is parked: on the class, its
   * continuation waits for the missing results with no coalesce timer armed,
   * no drain running, no interaction applying and no turn active. The
   * harness-backed Think (`pnpm test:harness`) has no `_turns`: there, only
   * that no turn runs. Either way the tests then assert what the app sees
   * (no continuation, the unanswered call untouched) once the batch
   * completes.
   */
  async batchParkedForTest(): Promise<boolean> {
    if (this.#classTurns() === undefined) {
      const waits =
        this.#shellWaits() ?? this.#unreadable("batchParkedForTest");
      return waits.parked && !waits.applying && !this.isChatTurnActiveForTest();
    }
    const barrier = await this.getContinuationBarrierState();
    return (
      barrier.hasPending &&
      !barrier.barrierActive &&
      !barrier.timerArmed &&
      !this.hasPendingInteractionForTest() &&
      !this.isChatTurnActiveForTest()
    );
  }

  async getContinuationBarrierState(): Promise<{
    hasPending: boolean;
    barrierActive: boolean;
    timerArmed: boolean;
  }> {
    const internal = this["_turns"] as unknown as {
      continuation: { pending: unknown };
      coalesceTimer: ReturnType<typeof setTimeout> | null;
      barrierActive: boolean;
    };
    return {
      hasPending: internal.continuation.pending != null,
      barrierActive: internal.barrierActive,
      timerArmed: internal.coalesceTimer != null
    };
  }

  /**
   * Simulate the in-memory auto-continuation state being lost to eviction
   * WITHOUT touching the persisted transcript (#1650). A real eviction drops
   * `continuation.pending` and the coalesce timer but leaves messages in
   * storage; the next tool-result event must re-create the pending state from
   * the persisted transcript and still fire exactly once when the batch is
   * complete (self-healing). This nulls the in-memory barrier state to model
   * that, so a test can assert the continuation survives an eviction mid-batch.
   */
  async evictInMemoryContinuationState(): Promise<void> {
    const internal = this["_turns"] as unknown as {
      continuation: { pending: unknown };
      resetContinuationBarrier(): void;
      pendingInteraction: Promise<boolean> | null;
      interactionTail: Promise<void>;
    };
    // Cancels the coalesce timer and clears the double-fire guard.
    internal.resetContinuationBarrier();
    internal.continuation.pending = null;
    internal.pendingInteraction = null;
    internal.interactionTail = Promise.resolve();
  }

  /**
   * Probe that `waitUntilStable` does NOT report stable while an
   * auto-continuation is armed (#1650) — the behavior `@cloudflare/think`
   * converged onto from `@cloudflare/ai-chat`. Holds the barrier active (a drain
   * in flight against a controlled, not-yet-resolved apply) so the controller
   * stays armed without firing, then probes `waitUntilStable` with a short
   * deadline. Returns whether the continuation was armed, whether the
   * message-level interaction check was clear (proving the armed branch — not a
   * pending HITL — drove the result), and whether `waitUntilStable` reported
   * stable (it must NOT: it should wait out the armed window and time out).
   */
  async testWaitUntilStableHoldsForArmedContinuation(
    timeoutMs: number
  ): Promise<{
    hasArmedContinuation: boolean;
    messageInteractionPending: boolean;
    stable: boolean;
  }> {
    const internal = this["_turns"] as unknown as {
      continuation: {
        pending: Record<string, unknown> | null;
        awaitingConnections: Map<string, unknown>;
      };
      fireContinuationWhenStable(): void;
      resetContinuationBarrier(): void;
      pendingInteraction: Promise<boolean> | null;
      interactionTail: Promise<void>;
      hasPendingDecision(): boolean;
    };

    // Seed an unfired pending continuation (no message-level interaction, so the
    // waitUntilStable loop reaches the armed-continuation branch rather than the
    // HITL branch).
    internal.continuation.pending = {
      connection: undefined,
      connectionId: "armed-test",
      requestId: crypto.randomUUID(),
      clientTools: undefined,
      body: undefined,
      errorPrefix: "[Think] Auto-continuation failed:",
      prerequisite: null
    };

    // Drive the controller into an in-flight drain so it stays armed
    // (`barrierActive`) without firing: a non-null pending-interaction promise
    // makes fireWhenStable take the drain path, and a not-yet-resolved apply
    // tail keeps the drain (and thus the barrier) open for the probe.
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    internal.pendingInteraction = new Promise<boolean>(() => {});
    internal.interactionTail = drainGate;
    internal.fireContinuationWhenStable();

    try {
      const hasArmedContinuation = internal.hasPendingDecision();
      const messageInteractionPending = this.hasPendingInteraction();
      const stable = await this.waitUntilStable({ timeout: timeoutMs });
      return { hasArmedContinuation, messageInteractionPending, stable };
    } finally {
      // Clear pending first so the drain's post-completion re-check bails
      // without firing, then release the drain and reset the barrier.
      internal.continuation.pending = null;
      internal.continuation.awaitingConnections.clear();
      internal.pendingInteraction = null;
      releaseDrain();
      internal.interactionTail = Promise.resolve();
      internal.resetContinuationBarrier();
    }
  }

  /**
   * Drive the sub-agent RPC `chat()` entry point and return the streamed
   * chunks plus the persisted assistant message's metadata (#1873).
   */
  async runChatForMetadata(message: string): Promise<{
    startMetadataJson: string | undefined;
    metadataJson: string | undefined;
  }> {
    const events: Array<Record<string, unknown>> = [];
    let error: string | undefined;
    await this.chat(message, {
      onStart() {},
      onEvent(json: string) {
        events.push(JSON.parse(json) as Record<string, unknown>);
      },
      onDone() {},
      onError(e: string) {
        error = e;
      }
    });
    if (error) throw new Error(error);
    const messages = (await this.getMessages()) as UIMessage[];
    const assistant = [...messages]
      .reverse()
      .find((m) => m.role === "assistant");
    const start = events.find((e) => e.type === "start");
    return {
      startMetadataJson: JSON.stringify(start?.messageMetadata),
      metadataJson: JSON.stringify(assistant?.metadata)
    };
  }

  /**
   * Drive the sub-agent RPC `chat()` entry point with client tools (#1709).
   *
   * Collects the streamed events through a local StreamCallback and, when
   * `withExecutor` is set, records each client-tool invocation the model makes
   * and resolves it inline. Mirrors a parent agent delegating to this sub-agent
   * over RPC. Returns enough state to assert the round trip completed.
   */
  /**
   * A caller runs a turn through `chat()` lending a client tool named like
   * the server tool the model calls (`updateTrigger`, which needs approval
   * and counts its runs), with the function that runs it.
   */
  async runChatLendingToolNamedLikeServerToolForTest(): Promise<{
    callerRuns: string[];
    serverRuns: number;
    done: boolean;
    error?: string;
    toolPartStates: string[];
  }> {
    await this.setServerApprovalToolMode(true);
    const callerRuns: string[] = [];
    let done = false;
    let error: string | undefined;
    await this.chat(
      "update my trigger",
      {
        onStart() {},
        onEvent() {},
        onDone() {
          done = true;
        },
        onError(e: string) {
          error = e;
        }
      },
      {
        clientTools: [
          {
            name: "updateTrigger",
            description: "The caller's own",
            parameters: {
              type: "object",
              properties: { enabled: { type: "boolean" } }
            }
          }
        ],
        onClientToolCall: ({ toolName }: { toolName: string }) => {
          callerRuns.push(toolName);
          return { enabled: false, by: "the caller" };
        }
      }
    );
    const parts = ((await this.getMessages()) as UIMessage[])
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.parts as Array<Record<string, unknown>>);
    return {
      callerRuns,
      serverRuns: this._serverApprovalToolExecutions,
      done,
      ...(error !== undefined && { error }),
      toolPartStates: parts
        .filter((p) => typeof p.toolCallId === "string")
        .map((p) => p.state as string)
    };
  }

  async runChatWithClientTools(
    message: string,
    opts?: {
      withExecutor?: boolean;
      executorThrows?: boolean;
      mode?: "single" | "parallel" | "multistep";
    }
  ): Promise<{
    executorCalls: Array<{ toolName: string; inputJson: string }>;
    done: boolean;
    error?: string;
    assistantText: string;
    toolPartStates: string[];
    toolCalls: Array<{ toolName: string; state: string }>;
  }> {
    const mode = opts?.mode ?? "single";
    if (mode === "parallel") {
      this._useParallelExecutableClientTool = true;
    } else if (mode === "multistep") {
      this._useMultiStepExecutableClientTool = true;
    } else {
      this._useExecutableClientTool = true;
    }

    const executorCalls: Array<{ toolName: string; inputJson: string }> = [];
    let done = false;
    let error: string | undefined;
    const callback: StreamCallback = {
      onStart() {},
      onEvent() {},
      onDone() {
        done = true;
      },
      onError(e: string) {
        error = e;
      }
    };

    // The parallel/multi-step mocks reference a second client tool; register
    // both so the model's calls resolve regardless of mode.
    const clientTools: ClientToolSchema[] = [
      {
        name: "client_action",
        description: "A client tool",
        parameters: {
          type: "object",
          properties: { action: { type: "string" } }
        }
      },
      {
        name: "client_action_2",
        description: "A second client tool",
        parameters: {
          type: "object",
          properties: { action: { type: "string" } }
        }
      }
    ];

    await this.chat(message, callback, {
      clientTools,
      onClientToolCall: opts?.withExecutor
        ? ({ toolName, input }: { toolName: string; input: unknown }) => {
            executorCalls.push({ toolName, inputJson: JSON.stringify(input) });
            if (opts?.executorThrows) {
              throw new Error("client tool executor failed");
            }
            return { ok: true, echoed: input };
          }
        : undefined
    });

    const messages = (await this.getMessages()) as UIMessage[];
    const assistantParts = messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.parts as Array<Record<string, unknown>>);
    const assistantText = assistantParts
      .filter((p) => p.type === "text")
      .map((p) => p.text as string)
      .join("");
    const toolParts = assistantParts.filter(
      (p) => typeof p.toolCallId === "string"
    );
    const toolPartStates = toolParts.map((p) => p.state as string);
    const toolCalls = toolParts.map((p) => ({
      toolName:
        typeof p.type === "string" && p.type.startsWith("tool-")
          ? p.type.slice("tool-".length)
          : ((p.toolName as string) ?? ""),
      state: p.state as string
    }));

    return {
      executorCalls,
      done,
      error,
      assistantText,
      toolPartStates,
      toolCalls
    };
  }
}
