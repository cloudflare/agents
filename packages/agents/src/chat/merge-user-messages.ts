/**
 * The message body the `merge` submit strategy stores: the user messages
 * that overlapping submits queued, joined into one so the turn that runs
 * answers all of them.
 */

import type { TextUIPart, UIMessage } from "ai";

/**
 * Join user messages into one. Text runs are concatenated, with a blank
 * line between messages; other parts keep their order. The result keeps
 * the last message's id and fields.
 *
 * @throws When `messages` is empty.
 *
 * @internal
 */
export function mergeUserMessages(messages: readonly UIMessage[]): UIMessage {
  const [first, ...rest] = messages;
  if (!first) {
    throw new Error("cannot merge an empty message list");
  }
  const parts: UIMessage["parts"] = [...first.parts];
  for (const message of rest) {
    appendText(parts, "\n\n");
    for (const part of message.parts) {
      if (part.type === "text") {
        appendText(parts, part.text);
      } else {
        parts.push(part);
      }
    }
  }
  const last = messages[messages.length - 1] ?? first;
  return { ...last, parts };
}

function appendText(parts: UIMessage["parts"], text: string): void {
  if (text.length === 0) {
    return;
  }
  const last = parts[parts.length - 1];
  if (last?.type === "text") {
    parts[parts.length - 1] = { ...last, text: last.text + text };
    return;
  }
  const part: TextUIPart = { type: "text", text };
  parts.push(part);
}
