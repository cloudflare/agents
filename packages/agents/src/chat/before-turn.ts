/**
 * What a turn settles before the model is called: the unanswered tool calls
 * in the transcript. One rule for `@cloudflare/ai-chat` and
 * `@cloudflare/think`.
 *
 * @internal Sibling-package support for `@cloudflare/ai-chat` and
 * `@cloudflare/think`, not a public API.
 */

import type { UIMessage } from "ai";
import {
  repairInterruptedToolParts,
  type RepairInterruptedToolPartsOptions,
  type RepairInterruptedToolPartsResult
} from "./repair-transcript";
import { partAwaitsClientInteraction, toolPartName } from "./tool-state";

export interface BeforeTurnRepairOptions extends Pick<
  RepairInterruptedToolPartsOptions,
  "repairPart" | "isSettled" | "normalizeInput"
> {
  /**
   * `true` when the turn continues the last message (an auto-continuation
   * after a tool result or approval, `continueLastTurn`, a recovery
   * continue). `false` when it starts a new reply.
   */
  continuation: boolean;
  /** Names of the tools a client is known to run (the schemas it sent). */
  clientToolNames: ReadonlySet<string>;
}

export interface BeforeTurnRepairResult extends RepairInterruptedToolPartsResult {
  /**
   * The calls a continuation turn left unanswered on purpose, because a
   * client is known to still answer them. When this is not empty the turn
   * has nothing to continue yet and must not call the model: the request
   * would hold a call with no result. The client's answer starts the
   * continuation.
   */
  keptToolCallIds: string[];
}

/**
 * Settle the tool calls the transcript leaves unanswered, before a turn calls
 * the model. A provider rejects a request that holds a tool call with no
 * result (`AI_MissingToolResultsError`), so a call nothing will answer in
 * time has to become a result first.
 *
 * - In a reply the conversation has moved past (any message a later message
 *   follows), every unanswered call is settled, whoever owns it: a server
 *   tool whose `execute()` died, a client tool the user never answered, an
 *   approval the user never gave, an approved call that never ran. The turn
 *   cannot succeed otherwise, a late answer has no continuation to run
 *   (`ChatTurns.takeContinuation`), and the AI SDK runs an approved call
 *   only in the last message.
 * - A turn that starts a new reply treats the last message the same way,
 *   except for an approved call, which the AI SDK runs. Its reply follows
 *   that message, so it moves past it.
 * - A continuation turn continues the last message. There it keeps what a
 *   client is known to still answer: an `input-available` call for a tool
 *   the client sent a schema for, and an `approval-requested` call. They are
 *   reported as `keptToolCallIds`, and the turn does not call the model
 *   while there are any. Any other unanswered call there is dead and is
 *   settled. An approved call is kept: the turn is about to run it.
 *
 * - An assistant message that ends in reasoning is stored as it is: a reply
 *   may complete with only reasoning. The model request leaves that
 *   reasoning out, and a message it leaves empty
 *   ({@link requestMessages}): Anthropic rejects a request in which an
 *   assistant message's final block is a thinking block. A reply cut off in
 *   its reasoning is settled by recovery, which removes it.
 *
 * A settled call goes through `repairPart`, the host's
 * `repairInterruptedToolPart` hook, which by default turns it into an errored
 * result ({@link interruptedToolPartAsError}).
 *
 * Pure. The host persists and broadcasts what changed.
 */
export function repairTranscriptBeforeTurn(
  messages: UIMessage[],
  options: BeforeTurnRepairOptions
): BeforeTurnRepairResult {
  const { continuation, clientToolNames } = options;
  const keptToolCallIds: string[] = [];
  const result = repairInterruptedToolParts(messages, {
    repairPart: options.repairPart,
    isSettled: options.isSettled,
    normalizeInput: options.normalizeInput,
    shouldRepair: (part, { isLastMessage }) => {
      const kept =
        continuation &&
        isLastMessage &&
        partAwaitsClientInteraction(part, clientToolNames);
      if (kept) {
        keptToolCallIds.push((part as { toolCallId: string }).toolCallId);
      }
      return !kept;
    },
    // The last message's approved calls are always kept.
    repairApprovalResponded: true,
    // A continuation turn writes into the last message.
    keepEmptyLastMessage: continuation,
    // A stored reply that ends in reasoning may have completed that way:
    // it is kept, and the reasoning is left out of the request only.
    stripReasoning: false
  });
  return { ...result, keptToolCallIds };
}

/**
 * Whether the message a continuation turn would continue still waits on a
 * client: the last message holds an `input-available` call for a tool the
 * client sent a schema for, or an `approval-requested` call. Then there is
 * nothing to continue yet. A host asks this first, before the turn stores
 * anything, and ends the turn without calling the model. It is the same test
 * {@link repairTranscriptBeforeTurn} uses for `keptToolCallIds`.
 */
export function continuationWaitsOnClient(
  messages: ReadonlyArray<{ role: string; parts: ReadonlyArray<unknown> }>,
  clientToolNames: ReadonlySet<string>
): boolean {
  const last = messages.at(-1);
  return (
    last?.role === "assistant" &&
    last.parts.some((part) =>
      partAwaitsClientInteraction(part, clientToolNames)
    )
  );
}

/**
 * Whether a tool answer's continuation of the last message has nothing to
 * run yet: every call the user approved there, and that has no result, is
 * a call of a tool the client runs (`clientToolNames`). The client runs it
 * and its result continues the reply; asked now, the model would get a
 * request holding an approved call with no result, which the AI SDK
 * refuses. An approved call the server runs is the continuation's to run,
 * so a message that holds one does not wait.
 */
export function approvedCallsWaitOnClient(
  messages: ReadonlyArray<{ role: string; parts: ReadonlyArray<unknown> }>,
  clientToolNames: ReadonlySet<string>
): boolean {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;
  let waits = false;
  for (const part of last.parts) {
    if (typeof part !== "object" || part === null) continue;
    const record = part as Record<string, unknown>;
    if (
      record.state !== "approval-responded" ||
      (record.approval as { approved?: unknown } | undefined)?.approved !== true
    ) {
      continue;
    }
    const name = toolPartName(record);
    if (name === undefined || !clientToolNames.has(name)) return false;
    waits = true;
  }
  return waits;
}

/**
 * The default for the hosts' `repairInterruptedToolPart` hook: the call
 * becomes an errored result, so the record survives and the provider gets a
 * result for it. The text says what is known about the call:
 *
 * - a call to a tool the client runs (`clientToolNames`): the conversation
 *   moved on before its result arrived. The tool may have run, and a result
 *   that arrives later is ignored, so the model is told it may have run;
 * - an approval the user never gave: the tool did not run;
 * - an approved call no turn ran: it did not run;
 * - anything else: a server tool whose execution was cut off. Its side
 *   effects may have happened, so the model is told it may have run.
 */
export function interruptedToolPartAsError(
  part: UIMessage["parts"][number],
  context: { clientToolNames?: ReadonlySet<string> } = {}
): UIMessage["parts"][number] {
  const record = part as Record<string, unknown>;
  const toolName = toolPartName(record);
  const errorText =
    record.state === "approval-responded"
      ? INTERRUPTED_TOOL_ERROR_TEXT.approvedNotRun
      : record.state === "approval-requested"
        ? INTERRUPTED_TOOL_ERROR_TEXT.approvalNotGiven
        : record.state === "input-available" &&
            toolName !== undefined &&
            context.clientToolNames?.has(toolName)
          ? INTERRUPTED_TOOL_ERROR_TEXT.clientNotAnswered
          : INTERRUPTED_TOOL_ERROR_TEXT.interrupted;
  return {
    ...part,
    state: "output-error",
    errorText
  } as UIMessage["parts"][number];
}

/** The texts {@link interruptedToolPartAsError} gives the model. */
export const INTERRUPTED_TOOL_ERROR_TEXT = {
  interrupted:
    "The tool call was interrupted before a result was recorded. The tool may still have run.",
  approvedNotRun:
    "The tool call was approved but did not run before the next turn started.",
  approvalNotGiven:
    "The conversation moved on before this tool call was approved or denied. It did not run.",
  clientNotAnswered:
    "The conversation moved on before this tool call was answered. The tool may still have run."
} as const;

/**
 * Whether the transcript ends in the model's answer: the latest message is
 * an assistant message whose last step has text (or a file) and no tool
 * call whose result is sent after it. The model wrote that step after every
 * tool result it was given, so there is nothing left for a continuation to
 * answer. Running one would send the provider a request that ends in
 * assistant text, which current Anthropic models reject as a prefill
 * (#1618, #2171).
 *
 * A step is the run of parts after a `step-start` part, which is how the AI
 * SDK's `convertToModelMessages` splits an assistant message into model
 * messages. A last step that holds a tool part ends in that tool's result,
 * whatever text sits beside it, so it is not an answer. A message with no
 * `step-start` at all (a plain-text reply, a hand-built message) is one step.
 *
 * A provider-executed tool (Anthropic web search, code execution) is the
 * exception: its call and its result both stay inside the assistant
 * message, so text after it still ends the request. Such a part is skipped.
 *
 * Reasoning is not an answer. A last step that holds only reasoning is
 * removed from the request before a turn (the core's reasoning-only step
 * rule in the before-turn repair), because Anthropic rejects an assistant
 * message whose final block is a signed thinking block. What the request
 * then ends in is the step before it, which is what this looks at: reasoning
 * is skipped here the same way.
 *
 * This assumes the host turns the transcript into model messages with
 * `convertToModelMessages`. An app that builds them another way can end a
 * request in assistant text where this returns `false`.
 */
export function transcriptEndsInAnswer(
  messages: ReadonlyArray<{ role: string; parts: ReadonlyArray<unknown> }>
): boolean {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;
  let hasContent = false;
  for (let i = last.parts.length - 1; i >= 0; i--) {
    const part = last.parts[i] as {
      type?: unknown;
      text?: unknown;
      providerExecuted?: unknown;
    };
    const type = typeof part.type === "string" ? part.type : "";
    if (type === "step-start") {
      // An empty step sends nothing to the model: look at the one before.
      if (hasContent) return true;
      continue;
    }
    if (type.startsWith("tool-") || type === "dynamic-tool") {
      if (part.providerExecuted === true) continue;
      return false;
    }
    if (
      type === "file" ||
      (type === "text" && typeof part.text === "string" && part.text.length > 0)
    ) {
      hasContent = true;
    }
  }
  return hasContent;
}
