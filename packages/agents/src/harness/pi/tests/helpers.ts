import {
  BACKGROUND_CONTEXT,
  withAbortSignal
} from "@earendil-works/chord/context";
import {
  configure,
  ROOT_CONVERSATION_ID,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type EntryRecord,
  type HarnessOptions,
  type SubmissionDraft,
  type SubmissionId,
  type UserInput
} from "@earendil-works/pi-durable";
import type { PiHarness } from "../index";

const BG = BACKGROUND_CONTEXT;

/** How a submission settled, as the tests compare it. */
export type Settled = {
  readonly status: "done" | "unanswered";
  readonly reason?: string;
  readonly text?: string;
};

/**
 * pi's `conversationCreated`, configuring every new top-level conversation
 * with `agent`, as an app sets its default model.
 */
export function defaultAgent(
  agent: AgentChange
): HarnessOptions["conversationCreated"] {
  return (tx, conversation: ConversationRecord) =>
    conversation.owner === undefined && conversation.parent === undefined
      ? configure(tx, conversation.id, agent)
      : undefined;
}

/** pi's reference to a pi-ai model. */
export function modelRef(model: { provider: string; id: string }) {
  return { provider: model.provider, modelId: model.id };
}

/** A conversation by id; the root is created on first use. */
export async function conversation(
  harness: PiHarness,
  id: number = ROOT_CONVERSATION_ID
): Promise<Conversation> {
  const pi = await harness.pi();
  if (id === ROOT_CONVERSATION_ID) return pi.root(BG);
  const found = await pi.conversation(id as ConversationId, BG);
  if (!found) throw new Error(`No conversation ${id}`);
  return found;
}

/** Submit input through `admit`, as an app must. */
export async function submit(
  harness: PiHarness,
  content: UserInput,
  options: Omit<
    Extract<SubmissionDraft, { type: "input" }>,
    "type" | "content"
  > & {
    readonly conversationId?: number;
  } = {}
): Promise<SubmissionId> {
  const { conversationId, ...draft } = options;
  const target = await conversation(harness, conversationId);
  const submission = await harness.admit(() =>
    target.submit(
      { type: "input", content, whenBusy: "followUp", ...draft },
      BG
    )
  );
  return submission.id;
}

/** Wait for a submission to settle, with the answer's text. */
export async function settle(
  harness: PiHarness,
  id: number,
  signal?: AbortSignal
): Promise<Settled> {
  const pi = await harness.pi();
  const submission = await pi.submission(id as SubmissionId, BG);
  if (!submission) return { status: "unanswered", reason: "not_found" };
  const settled = await submission.wait(
    signal ? withAbortSignal(signal, BG) : BG
  );
  if (settled.status === "unanswered") {
    return { status: "unanswered", reason: settled.reason };
  }
  if (settled.type === "write") return { status: "done" };
  const answer = await pi.commit((tx) => tx.entry(settled.answer), BG);
  return { status: "done", text: textOf(answer) };
}

/** The active transcript of a conversation. */
export async function transcript(
  harness: PiHarness,
  id?: number
): Promise<EntryRecord[]> {
  return [...(await (await conversation(harness, id)).context(BG)).entries];
}

/** Submit and wait, with the transcript after. */
export async function prompt(
  harness: PiHarness,
  content: UserInput,
  conversationId?: number
): Promise<Settled & { readonly entries: EntryRecord[] }> {
  const id = await submit(harness, content, { conversationId });
  const settled = await settle(harness, id);
  return { ...settled, entries: await transcript(harness, conversationId) };
}

/** The text of an entry's first model message. */
export function textOf(entry: EntryRecord | undefined): string {
  const content = entry?.model?.[0]?.content;
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) =>
      "text" in part && typeof part.text === "string" ? part.text : ""
    )
    .join("");
}

/**
 * The text of each transcript entry that carries a model message. A tool
 * call with no text is "".
 */
export function entryTexts(entries: readonly EntryRecord[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "pi.reset") return ["Context reset"];
    if (entry.kind === "pi.system" || entry.model?.[0] === undefined) return [];
    return [textOf(entry)];
  });
}
