/**
 * How a paused `createExecuteTool` execution is found in, and settled on,
 * a stored reply. Internal: Think and the harness-backed Think both use it.
 */
import type { UIMessage } from "ai";

/** The tool call id of a part whose output carries `executionId`, if any. */
export function executionToolCallIn(
  message: UIMessage,
  executionId: string,
  pausedOnly: boolean
): string | null {
  if (message.role !== "assistant") return null;
  for (const part of message.parts as unknown as Array<
    Record<string, unknown>
  >) {
    if (part.state !== "output-available") continue;
    if (typeof part.toolCallId !== "string") continue;
    const output = part.output as
      | { status?: unknown; executionId?: unknown }
      | null
      | undefined;
    if (
      output != null &&
      typeof output === "object" &&
      (!pausedOnly || output.status === "paused") &&
      output.executionId === executionId
    ) {
      return part.toolCallId;
    }
  }
  return null;
}

/**
 * `parts` without the text and reasoning that follow the part for
 * `toolCallId`, up to the end of the step that read its output: the rest of
 * the tool call's own step and the next one. Later steps answer other tool
 * results and are kept. Returns `parts` itself when nothing is dropped.
 */
export function dropGenerationAfterToolCall(
  parts: UIMessage["parts"],
  toolCallId: string
): UIMessage["parts"] {
  const index = parts.findIndex(
    (part) => "toolCallId" in part && part.toolCallId === toolCallId
  );
  if (index === -1) return parts;
  let end = parts.length;
  let stepStarts = 0;
  for (let i = index + 1; i < parts.length; i++) {
    if (parts[i].type === "step-start" && ++stepStarts === 2) {
      end = i;
      break;
    }
  }
  const kept = parts.filter(
    (part, i) =>
      i <= index ||
      i >= end ||
      (part.type !== "text" && part.type !== "reasoning")
  );
  return kept.length === parts.length ? parts : kept;
}
