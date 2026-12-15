/**
 * A tab's messages hold only the tool calls the server's model made.
 *
 * A tab sends its copy of the chat: with every chat request, and as a
 * pushed transcript (`cf_agent_chat_messages`). Its copy can answer a call
 * the server holds open (an approval, a client tool's output), but the
 * calls themselves are the server's: the model made them, with their tool
 * and input. A server tool runs for a call left open in the stored chat
 * (an approved one runs before the model is asked again), so a call that
 * first appears in a tab's copy is never stored open, and a call the
 * server holds keeps the tool and input it was made with.
 */

import type { UIMessage } from "ai";

type ToolCallPart = UIMessage["parts"][number] & {
  toolCallId: string;
  state?: unknown;
  toolName?: unknown;
  input?: unknown;
};

/**
 * Whether a part is a tool call, by its type alone: the AI SDK reads it as
 * one whatever its `toolCallId` is.
 */
function isToolPart(part: UIMessage["parts"][number]): boolean {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

/** A tool part with the call id every call is looked up by. */
function isToolCallPart(
  part: UIMessage["parts"][number]
): part is ToolCallPart {
  const id = (part as { toolCallId?: unknown }).toolCallId;
  return isToolPart(part) && typeof id === "string" && id !== "";
}

/** Whether a call has its result, its error or its denial. */
function isSettled(part: ToolCallPart): boolean {
  return (
    part.state === "output-available" ||
    part.state === "output-error" ||
    part.state === "output-denied"
  );
}

/**
 * `messages`, a tab's copy of the chat, with only the tool calls the server
 * made.
 *
 * - A call `stored` holds open keeps its stored tool and input; the rest
 *   of the tab's copy (its state, approval and output) is the tab's
 *   answer. An approval answers only the approval the server asked for,
 *   by its id, while it is still asked; otherwise the call is the stored
 *   one. An approval `stored` holds answered stands: the tab's copy counts
 *   only with the same approval (its id and its answer). One `stored`
 *   holds settled is the stored one.
 * - A call is looked up in the stored message with the tab's message id,
 *   so two replies that use one call id (a provider can reuse ids) each
 *   keep their own call; a call that message does not hold is one
 *   `stored` does not hold. Only a message `stored` has no id for (a reply
 *   the tab holds under another id) is looked up in the whole of `stored`:
 *   a stored part identical to the tab's first, otherwise the later part
 *   with its call id. Within one message that holds a call id twice, the
 *   same: a stored part identical to the tab's first, otherwise the
 *   later one.
 * - A call `stored` does not hold is kept only settled (a result, an error
 *   or a denial, which runs nothing). One still open is left out, and a
 *   message left with no parts goes.
 * - A tool part without a call id (one that is not a non-empty string) is
 *   left out, open or settled: it answers no call the server made.
 *
 * Use it on what a tab sends, never on what the server writes.
 *
 * @param messages - The tab's messages.
 * @param stored - The stored chat the tab's calls are looked up in.
 * @returns `messages` itself when nothing changed.
 */
export function onlyServerToolCalls(
  messages: UIMessage[],
  stored: readonly UIMessage[]
): UIMessage[];
export function onlyServerToolCalls(
  messages: readonly UIMessage[],
  stored: readonly UIMessage[]
): readonly UIMessage[];
export function onlyServerToolCalls(
  messages: readonly UIMessage[],
  stored: readonly UIMessage[]
): readonly UIMessage[] {
  if (!messages.some((message) => message.parts.some(isToolPart))) {
    return messages;
  }
  const byMessage = new Map<string, Map<string, ToolCallPart[]>>();
  const anywhere = new Map<string, ToolCallPart[]>();
  for (const message of stored) {
    const calls =
      byMessage.get(message.id) ?? new Map<string, ToolCallPart[]>();
    byMessage.set(message.id, calls);
    for (const part of message.parts) {
      if (!isToolCallPart(part)) continue;
      for (const map of [calls, anywhere]) {
        const parts = map.get(part.toolCallId) ?? [];
        parts.push(part);
        map.set(part.toolCallId, parts);
      }
    }
  }
  /** The stored call `part` answers, if the server made it. */
  const storedCall = (
    message: UIMessage,
    part: ToolCallPart
  ): ToolCallPart | undefined => {
    const parts = (byMessage.get(message.id) ?? anywhere).get(part.toolCallId);
    if (parts === undefined) return undefined;
    const sent = JSON.stringify(part);
    return (
      parts.find((made) => JSON.stringify(made) === sent) ??
      parts[parts.length - 1]
    );
  };
  let changed = false;
  const result = messages.flatMap((message) => {
    let partsChanged = false;
    const parts = message.parts.flatMap((part) => {
      if (!isToolPart(part)) return [part];
      if (!isToolCallPart(part)) {
        partsChanged = true;
        return [];
      }
      const made = storedCall(message, part);
      if (made === undefined) {
        if (isSettled(part)) return [part];
        partsChanged = true;
        return [];
      }
      // A settled call stays as the server settled it: reopened, an
      // approved copy would run it again. An approval the server did not
      // ask for would run a call that was never waiting on one.
      if (isSettled(made) || !answersApproval(part, made)) {
        if (JSON.stringify(part) === JSON.stringify(made)) return [part];
        partsChanged = true;
        return [made];
      }
      if (
        part.type === made.type &&
        part.toolName === made.toolName &&
        JSON.stringify(part.input) === JSON.stringify(made.input)
      ) {
        return [part];
      }
      partsChanged = true;
      return [
        {
          ...part,
          type: made.type,
          ...("toolName" in made && { toolName: made.toolName }),
          input: made.input
        } as UIMessage["parts"][number]
      ];
    });
    if (!partsChanged) return [message];
    changed = true;
    return parts.length === 0 && message.parts.length > 0
      ? []
      : [{ ...message, parts }];
  });
  return changed ? result : messages;
}

/**
 * Whether `part` may answer the open call `made`: an approval only the one
 * `made` still asks, by its id. Once `made` holds an answered approval,
 * that answer stands: `part` counts only with the same approval (a tab
 * sending again what it approved, or the output of the call it approved).
 */
function answersApproval(part: ToolCallPart, made: ToolCallPart): boolean {
  if (made.state === "approval-responded") {
    const stored = approvalOf(made);
    const sent = approvalOf(part);
    return (
      stored.id !== undefined &&
      sent.id === stored.id &&
      sent.approved === stored.approved
    );
  }
  if (part.state !== "approval-responded") return true;
  const asked = approvalOf(made).id;
  return (
    made.state === "approval-requested" &&
    asked !== undefined &&
    asked === approvalOf(part).id
  );
}

function approvalOf(part: ToolCallPart): { id?: string; approved?: unknown } {
  const approval = (part as { approval?: { id?: unknown; approved?: unknown } })
    .approval;
  return {
    ...(typeof approval?.id === "string" && { id: approval.id }),
    approved: approval?.approved
  };
}
