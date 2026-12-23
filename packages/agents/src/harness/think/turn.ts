/**
 * What a turn does next, read from durable state alone: the operation's
 * progress fields and its assistant message. The harness asks after every
 * step, and again after an eviction, so a turn picks up exactly where its
 * last durable write left it.
 */
import type { UIMessage } from "ai";

type UIPart = UIMessage["parts"][number];

/** A tool call part of a UI message. */
export type ToolCallPart = Extract<UIPart, { toolCallId: string }>;

/** The next thing a turn does. */
export type TurnAction =
  /** A model call was cut short; rebuild it from its stream. */
  | { readonly _tag: "recover-model" }
  | { readonly _tag: "call-model" }
  /** Run these server tool calls, then call the model again. */
  | { readonly _tag: "run-tools"; readonly calls: readonly ToolCallPart[] }
  /** A client tool result or an approval is needed before going on. */
  | { readonly _tag: "await-input" }
  | { readonly _tag: "end" };

/** The durable progress of a turn. */
export type TurnProgress = {
  readonly streamId: string | undefined;
  readonly pendingModel: boolean;
  readonly steps: number;
};

/** Whether a part is a tool call. */
export function isToolCallPart(part: UIPart): part is ToolCallPart {
  return (
    (part.type.startsWith("tool-") || part.type === "dynamic-tool") &&
    "toolCallId" in part
  );
}

/** The tool name a tool call part carries. */
export function toolNameOf(part: ToolCallPart): string {
  return part.type === "dynamic-tool"
    ? part.toolName
    : part.type.slice("tool-".length);
}

/** Where a message's last model step starts: its last `step-start`, or -1. */
function lastStepStart(message: UIMessage): number {
  let start = -1;
  message.parts.forEach((part, index) => {
    if (part.type === "step-start") start = index;
  });
  return start;
}

/** The parts of a message's last model step. */
export function lastStep(message: UIMessage): UIPart[] {
  return message.parts.slice(lastStepStart(message) + 1);
}

/**
 * A reply as the model call that made its last step was sent it: the
 * steps before that one. Undefined when it has no earlier step.
 */
export function beforeLastStep(message: UIMessage): UIMessage | undefined {
  const start = lastStepStart(message);
  return start > 0
    ? { ...message, parts: message.parts.slice(0, start) }
    : undefined;
}

/** Whether a tool call has its result, error or denial. */
export function isSettled(part: ToolCallPart): boolean {
  return (
    part.state === "output-available" ||
    part.state === "output-error" ||
    part.state === "output-denied"
  );
}

/**
 * Decide the turn's next action.
 *
 * @param progress - The operation's durable progress.
 * @param message - The turn's assistant message, once it has one.
 * @param isServerTool - Whether the harness runs a tool of this name.
 * @param maxSteps - Most model calls one operation makes.
 * @param approvedWaits - Whether an approved call the harness does not run
 *   holds the turn. Not inside a running turn: the approval was the
 *   answer, and the model is called with the call left as it is.
 * @returns What to do next.
 */
export function nextAction(
  progress: TurnProgress,
  message: UIMessage | undefined,
  isServerTool: (name: string, part: ToolCallPart) => boolean,
  maxSteps: number,
  approvedWaits = true
): TurnAction {
  if (progress.streamId !== undefined) return { _tag: "recover-model" };
  if (message === undefined) {
    return progress.pendingModel ? { _tag: "call-model" } : { _tag: "end" };
  }
  const runnable: ToolCallPart[] = [];
  let awaiting = false;
  for (const part of lastStep(message)) {
    if (!isToolCallPart(part) || isSettled(part) || part.providerExecuted) {
      continue;
    }
    const server = isServerTool(toolNameOf(part), part);
    switch (part.state) {
      case "input-available":
        if (server) runnable.push(part);
        else awaiting = true;
        break;
      case "approval-responded":
        if (server && part.approval.approved) runnable.push(part);
        else if (approvedWaits) awaiting = true;
        break;
      case "approval-requested":
        awaiting = true;
        break;
      case "input-streaming":
        // Only an interrupted model call leaves one, and recovery drops it.
        break;
    }
  }
  if (runnable.length > 0) return { _tag: "run-tools", calls: runnable };
  if (awaiting) return { _tag: "await-input" };
  if (progress.pendingModel && progress.steps < maxSteps) {
    return { _tag: "call-model" };
  }
  return { _tag: "end" };
}

/** The text of a message's text parts. */
export function textOf(message: UIMessage | undefined): string {
  if (!message) return "";
  return message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/**
 * The partial message an interrupted model call leaves, made safe to keep:
 * tool calls whose input never finished streaming are dropped, since the
 * model never committed to them.
 */
export function settledPartial(message: UIMessage): UIMessage {
  return {
    ...message,
    parts: message.parts.filter(
      (part) => !(isToolCallPart(part) && part.state === "input-streaming")
    )
  };
}

/** Whether a message has anything besides step markers. */
export function hasContent(message: UIMessage): boolean {
  return message.parts.some((part) => part.type !== "step-start");
}
