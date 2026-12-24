/**
 * AI SDK v4 message parts in their current form, and a session whose reads
 * return them so.
 */
import type { Session, SessionMessage } from "agents/sessions";
import type { UIMessage } from "ai";

/** A tool call as AI SDK v4 stored it. */
export type V4ToolInvocation = {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  state: "partial-call" | "call" | "result" | "error";
  /** The round of tool calls it belongs to, from 0. */
  step?: number;
};

/** The current state of a tool part for each v4 state. */
const STATE_MAP = {
  "partial-call": "input-streaming",
  call: "input-available",
  result: "output-available",
  error: "output-error"
} as const;

/** The fields that tell a v4 part from a current one of the same `type`. */
type MaybeV4Part = {
  type?: unknown;
  toolInvocation?: Partial<V4ToolInvocation> | null;
  reasoning?: unknown;
  text?: unknown;
  mimeType?: unknown;
  data?: unknown;
  url?: unknown;
  filename?: unknown;
  source?: {
    id?: unknown;
    url?: unknown;
    title?: unknown;
    providerMetadata?: unknown;
  } | null;
};

/**
 * The call a v4 `tool-invocation` part holds. A current part of a tool named
 * "invocation" has the same `type` and no `toolInvocation`.
 */
function v4ToolInvocation(part: MaybeV4Part): V4ToolInvocation | undefined {
  return part.type === "tool-invocation" &&
    typeof part.toolInvocation?.toolName === "string"
    ? (part.toolInvocation as V4ToolInvocation)
    : undefined;
}

function hasResult(invocation: V4ToolInvocation): boolean {
  return invocation.state === "result" || invocation.result !== undefined;
}

function toolInvocationToPart(invocation: V4ToolInvocation) {
  return {
    type: `tool-${invocation.toolName}`,
    toolCallId: invocation.toolCallId,
    state: STATE_MAP[invocation.state] || "input-available",
    input: invocation.args,
    // A call with no result gets no `output`: that would make it look
    // answered, and the repair before the next turn would leave it.
    ...(hasResult(invocation) && { output: invocation.result ?? null })
  };
}

/**
 * One part, converted when it is in the v4 shape and returned by reference
 * when it is not. The type alone does not say: `file` and `reasoning` are
 * types today too.
 *
 * Follows the AI SDK's data migration guide
 * (https://ai-sdk.dev/docs/migration-guides/migration-guide-5-0-data), except
 * that a file's base64 `data` becomes a data URL: `url` has to be a URL.
 */
function convertV4Part(part: unknown): unknown {
  const v4 = part as MaybeV4Part;
  switch (v4.type) {
    case "tool-invocation": {
      const invocation = v4ToolInvocation(v4);
      return invocation ? toolInvocationToPart(invocation) : part;
    }
    case "reasoning":
      return typeof v4.reasoning === "string" && v4.text === undefined
        ? { type: "reasoning", text: v4.reasoning }
        : part;
    case "file":
      return typeof v4.mimeType === "string" &&
        typeof v4.data === "string" &&
        v4.url === undefined
        ? {
            type: "file",
            mediaType: v4.mimeType,
            url: /^[a-z][a-z0-9+.-]*:/i.test(v4.data)
              ? v4.data
              : `data:${v4.mimeType};base64,${v4.data}`,
            ...(v4.filename !== undefined && { filename: v4.filename })
          }
        : part;
    case "source": {
      const { id, url, title, providerMetadata } = v4.source ?? {};
      return typeof id === "string" && typeof url === "string"
        ? {
            type: "source-url",
            sourceId: id,
            url,
            ...(title !== undefined && { title }),
            ...(providerMetadata !== undefined && { providerMetadata })
          }
        : part;
    }
    default:
      return part;
  }
}

/**
 * Parts in their current form: each v4 part converted, and the rounds of v4
 * tool calls told apart.
 *
 * v4 told them apart when it built a model request, by each call's `step` and
 * by text that follows a call. The AI SDK now does it by `step-start` parts
 * alone: without one, calls made one after another are sent as parallel
 * calls, and the text written from their results is sent before the results.
 * So a missing one is added where the step changes, and before text that
 * follows calls that all have their result. (Text beside a call that waits
 * for its result stays in that call's step: the reply does not end in an
 * answer yet.)
 *
 * Only v4 tool calls add one, so converting again adds none. Parts with
 * nothing from v4 in them are returned by reference.
 */
export function convertV4Parts<T>(parts: readonly T[]): readonly T[] {
  const converted: unknown[] = [];
  /** The v4 calls since the last `step-start`. */
  let round: { step: number; answered: boolean } | undefined;
  for (const part of parts) {
    const { type } = part as MaybeV4Part;
    const invocation = v4ToolInvocation(part as MaybeV4Part);
    if (type === "step-start") round = undefined;
    if (invocation) {
      const step = invocation.step ?? 0;
      if (round && round.step !== step) {
        converted.push({ type: "step-start" });
        round = undefined;
      }
      round = {
        step,
        answered: (round?.answered ?? true) && hasResult(invocation)
      };
    } else if (type === "text" && round?.answered) {
      converted.push({ type: "step-start" });
      round = undefined;
    }
    converted.push(convertV4Part(part));
  }
  return converted.length === parts.length &&
    converted.every((part, i) => part === parts[i])
    ? parts
    : (converted as T[]);
}

/** {@link convertV4Parts} on a message that has parts. */
export function convertV4Message<M extends { parts: unknown[] }>(
  message: M
): M {
  const parts = convertV4Parts(message.parts);
  return parts === message.parts ? message : { ...message, parts };
}

/**
 * Make every message this session reads come back with its parts in their
 * current form.
 *
 * An earlier version moved v4 chats to Sessions with v4 parts still in them.
 * A turn reads the stored messages from many places (the chat module, this
 * package and the app all hold this one handle), and a v4 part any of them
 * passes on makes the model call throw. Converting where they are read
 * covers them all, and leaves the stored rows as they are.
 *
 * Not covered: what `compact()` gives a compaction function, and `search()`.
 * A new method of `Session` has to be sorted into converted here or not: the
 * lists in `tests/stored-v4-parts.test.ts` fail until it is.
 */
export function readV4PartsAsCurrent(session: Session): Session {
  const current = (message: SessionMessage): SessionMessage =>
    Array.isArray(message.parts)
      ? (convertV4Message(message as unknown as UIMessage) as SessionMessage)
      : message;
  const currentOrNull = (message: SessionMessage | null) =>
    message && current(message);

  const history = session.history.bind(session);
  // `historyBatches()` reads through this one.
  session.history = async function* (options) {
    for await (const message of history(options)) yield current(message);
  };
  const getHistory = session.getHistory.bind(session);
  session.getHistory = async (options) =>
    (await getHistory(options)).map(current);
  const getRecentHistory = session.getRecentHistory.bind(session);
  session.getRecentHistory = async (maxContentBytes, options) => {
    const recent = await getRecentHistory(maxContentBytes, options);
    return { ...recent, messages: recent.messages.map(current) };
  };
  const messagesById = session.internal_messagesById.bind(session);
  session.internal_messagesById = async (ids) =>
    new Map(
      [...(await messagesById(ids))].map(([id, message]) => [
        id,
        current(message)
      ])
    );
  const getMessage = session.getMessage.bind(session);
  session.getMessage = async (id) => currentOrNull(await getMessage(id));
  const getLatestLeaf = session.getLatestLeaf.bind(session);
  session.getLatestLeaf = async () => currentOrNull(await getLatestLeaf());
  const getBranches = session.getBranches.bind(session);
  session.getBranches = async (messageId) =>
    (await getBranches(messageId)).map(current);
  return session;
}
