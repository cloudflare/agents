/**
 * The request a continuation sends the model.
 *
 * A reply that was cut off is kept and continued: the model is sent the
 * conversation with that partial reply last. A request that ends in an
 * assistant message is a "prefill". Some providers reject it, and others
 * answer it by starting the reply again from the top, so the stored reply
 * holds its content twice. A continuation's request therefore ends in one
 * user message that asks the model to carry on. That message shapes the
 * request only: it is never stored and never sent to a tab.
 *
 * One place for both hosts: a host that builds the model request itself
 * (Think) calls {@link ensureValidContinueCheckpoint} on its model messages;
 * a host whose app builds it from the chat's messages (`AIChatAgent`) shows
 * the app {@link withContinueCheckpoint}'s list for the length of the call.
 */
import type { ModelMessage, UIMessage } from "ai";

/** @internal What a continuation asks of the model. */
export const CONTINUE_CHECKPOINT_PROMPT =
  "Continue your previous response from exactly where it left off. Do not repeat any of it.";

/** @internal The id of the user message that carries the prompt. */
export const CONTINUE_CHECKPOINT_MESSAGE_ID = "cf_continue_checkpoint";

/**
 * End a model request that would end in an assistant message with the
 * continue prompt, as a user message.
 *
 * @internal
 */
export function ensureValidContinueCheckpoint(
  messages: ModelMessage[]
): ModelMessage[] {
  if (messages.length === 0) return messages;
  if (messages[messages.length - 1]?.role !== "assistant") return messages;
  return [...messages, { role: "user", content: CONTINUE_CHECKPOINT_PROMPT }];
}

/**
 * Whether the model request built from `messages` ends in an assistant
 * message, as the SDK's `convertToModelMessages` builds it.
 *
 * The SDK sends each step of the last assistant message as one assistant
 * block, followed by the results of the tools the agent or a client ran in
 * that step. So the request ends in the assistant when the reply's last
 * step holds something and none of it is such a tool: text, reasoning, a
 * file, or a tool the provider ran itself (its call and result both stay in
 * the assistant's block). A step that holds a local tool ends in that
 * tool's result, which the model answers; one whose call still waits for
 * its result is not continued.
 *
 * @internal
 */
export function endsInAssistantReply(messages: readonly UIMessage[]): boolean {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;
  // The last step that holds anything: the parts after the last
  // `step-start` that has parts after it.
  let end = last.parts.length;
  while (end > 0 && last.parts[end - 1].type === "step-start") end--;
  if (end === 0) return false;
  let start = end;
  while (start > 0 && last.parts[start - 1].type !== "step-start") start--;
  for (let i = start; i < end; i++) {
    const part = last.parts[i];
    const isTool =
      part.type === "dynamic-tool" || part.type.startsWith("tool-");
    if (
      isTool &&
      (part as { providerExecuted?: boolean }).providerExecuted !== true
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The messages an app builds a continuation's request from: `messages`,
 * followed by the continue prompt as a user message when the request would
 * otherwise end in the assistant's partial reply. The same list when not.
 *
 * @internal
 */
export function withContinueCheckpoint<M extends UIMessage>(
  messages: readonly M[]
): readonly M[] {
  if (!endsInAssistantReply(messages)) return messages;
  const checkpoint = {
    id: CONTINUE_CHECKPOINT_MESSAGE_ID,
    role: "user",
    parts: [{ type: "text", text: CONTINUE_CHECKPOINT_PROMPT }]
  } as M;
  return [...messages, checkpoint];
}

/**
 * `messages` without the continue prompt's message: what is stored and what
 * a tab is sent. The same list when it holds none.
 *
 * @internal
 */
export function withoutContinueCheckpoint<M extends { id: string }>(
  messages: M[]
): M[] {
  return messages.some(
    (message) => message.id === CONTINUE_CHECKPOINT_MESSAGE_ID
  )
    ? messages.filter(
        (message) => message.id !== CONTINUE_CHECKPOINT_MESSAGE_ID
      )
    : messages;
}
