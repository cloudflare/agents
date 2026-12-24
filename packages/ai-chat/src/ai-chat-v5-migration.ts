import type { UIMessage } from "ai";
import { normalizeToolInput } from "agents/chat";

/**
 * AI SDK v5 Migration following https://jhak.im/blog/ai-sdk-migration-handling-previously-saved-messages
 * Using exact types from the official AI SDK documentation
 */

/**
 * Heal tool parts whose persisted `input` is not a provider-acceptable object.
 *
 * The write boundary (`applyChunkToParts`) now coerces malformed input to `{}`,
 * but sessions corrupted before that guard shipped still carry a `null`,
 * `undefined`, `""`, array, or stringified-JSON `input` in storage. Because
 * the Anthropic Messages API rejects a `tool_use` block whose `input` is not an
 * object, such a session 400s on every later turn and stays wedged across
 * reconnects/redeploys/evictions. Repairing on load (where there's no
 * framework-side `convertToModelMessages` to hook) unwedges them without
 * per-DO storage surgery. Only malformed inputs are touched; a healthy message
 * is returned by reference so the persistence cache stays a no-op.
 *
 * An absent `input` key is treated as `undefined` (→ `{}`): a JSON round-trip of
 * `input: undefined` drops the key entirely (e.g. a tool call interrupted at the
 * `tool-input-start` stage), so the missing-key case must coerce too. Mirrors
 * the read-side repair in `@cloudflare/think`.
 */
function normalizeToolPartInputs(message: UIMessage): UIMessage {
  const parts = message.parts;
  const isMalformedToolPart = (part: unknown): boolean => {
    const record = part as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (!(type.startsWith("tool-") || type === "dynamic-tool")) return false;
    return normalizeToolInput(record.input).changed;
  };

  if (!parts.some(isMalformedToolPart)) return message;

  const nextParts = parts.map((part) => {
    if (!isMalformedToolPart(part)) return part;
    const record = part as Record<string, unknown>;
    return {
      ...record,
      input: normalizeToolInput(record.input).input
    } as UIMessage["parts"][number];
  });
  return { ...message, parts: nextParts };
}

/**
 * One-shot deprecation warnings (warns once per key per session).
 */
const _deprecationWarnings = new Set<string>();
function warnDeprecated(id: string, message: string) {
  if (!_deprecationWarnings.has(id)) {
    _deprecationWarnings.add(id);
    console.warn(`[@cloudflare/ai-chat] Deprecated: ${message}`);
  }
}

/**
 * AI SDK v5 Message Part types reference (from official AI SDK documentation)
 *
 * The migration logic below transforms legacy messages to match these official AI SDK v5 formats:
 * - TextUIPart: { type: "text", text: string, state?: "streaming" | "done" }
 * - ReasoningUIPart: { type: "reasoning", text: string, state?: "streaming" | "done", providerMetadata?: Record<string, unknown> }
 * - FileUIPart: { type: "file", mediaType: string, filename?: string, url: string }
 * - ToolUIPart: { type: `tool-${string}`, toolCallId: string, state: "input-streaming" | "input-available" | "output-available" | "output-error", input?: Record<string, unknown>, output?: unknown, errorText?: string, providerExecuted?: boolean }
 */

/**
 * Tool invocation from v4 format
 */
type ToolInvocation = {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  state: "partial-call" | "call" | "result" | "error";
};

/**
 * Legacy part from v4 format
 */
type LegacyPart = {
  type: string;
  text?: string;
  url?: string;
  data?: string;
  mimeType?: string;
  mediaType?: string;
  filename?: string;
};

/**
 * Legacy message format from AI SDK v4
 */
export type LegacyMessage = {
  id?: string;
  role: string;
  content: string;
  reasoning?: string;
  toolInvocations?: ToolInvocation[];
  parts?: LegacyPart[];
  [key: string]: unknown;
};

/**
 * Corrupt content item
 */
type CorruptContentItem = {
  type: string;
  text: string;
};

/**
 * Corrupted message format - has content as array instead of parts
 */
export type CorruptArrayMessage = {
  id?: string;
  role: string;
  content: CorruptContentItem[];
  reasoning?: string;
  toolInvocations?: ToolInvocation[];
  [key: string]: unknown;
};

/**
 * Union type for messages that could be in any format
 */
export type MigratableMessage = LegacyMessage | CorruptArrayMessage | UIMessage;

/**
 * Tool call state mapping for v4 to v5 migration
 */
const STATE_MAP = {
  "partial-call": "input-streaming",
  call: "input-available",
  result: "output-available",
  error: "output-error"
} as const;

/**
 * Checks if a message is already in the UIMessage format (has parts array)
 */
export function isUIMessage(message: unknown): message is UIMessage {
  return (
    typeof message === "object" &&
    message !== null &&
    "parts" in message &&
    Array.isArray((message as { parts: unknown }).parts)
  );
}

/**
 * Type guard to check if a message is in legacy format (content as string)
 */
function isLegacyMessage(message: unknown): message is LegacyMessage {
  return (
    typeof message === "object" &&
    message !== null &&
    "role" in message &&
    "content" in message &&
    typeof (message as { role: unknown }).role === "string" &&
    typeof (message as { content: unknown }).content === "string"
  );
}

/**
 * Type guard to check if a message has corrupted array content format
 * Detects: {role: "user", content: [{type: "text", text: "..."}]}
 */
function isCorruptArrayMessage(
  message: unknown
): message is CorruptArrayMessage {
  return (
    typeof message === "object" &&
    message !== null &&
    "role" in message &&
    "content" in message &&
    typeof (message as { role: unknown }).role === "string" &&
    Array.isArray((message as { content: unknown }).content) &&
    !("parts" in message) // Ensure it's not already a UIMessage
  );
}

/**
 * Internal message part type for transformation
 */
type TransformMessagePart = {
  type: string;
  text?: string;
  toolCallId?: string;
  state?: string;
  input?: Record<string, unknown>;
  output?: unknown;
};

/** Whether an item of array content is one the conversion reads. */
function hasText(item: unknown): boolean {
  return typeof item === "object" && item !== null && "text" in item;
}

/** Whether the parts made from `content` hold all of it. */
function isReadableContent(content: unknown): boolean {
  return (
    content === undefined ||
    typeof content === "string" ||
    (Array.isArray(content) && content.every(hasText))
  );
}

/** A v4 tool invocation as the tool part it is today. */
function toolInvocationToPart(invocation: ToolInvocation) {
  return {
    type: `tool-${invocation.toolName}`,
    toolCallId: invocation.toolCallId,
    state: STATE_MAP[invocation.state] || "input-available",
    input: invocation.args,
    output: invocation.result !== undefined ? invocation.result : null
  };
}

/** The fields that tell a v4 part from a current one of the same `type`. */
type MaybeV4Part = {
  type?: unknown;
  toolInvocation?: Partial<ToolInvocation> | null;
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
 * One part of a message that has parts, converted when it is in the v4 shape
 * and returned by reference when it is not. The type alone does not say:
 * `file` and `reasoning` are types today too, and a current tool named
 * "invocation" also has the type `tool-invocation`.
 *
 * Follows the AI SDK's data migration guide
 * (https://ai-sdk.dev/docs/migration-guides/migration-guide-5-0-data), except
 * that a file's base64 `data` becomes a data URL: `url` has to be a URL.
 */
function convertV4Part(part: unknown): unknown {
  const v4 = part as MaybeV4Part;
  switch (v4.type) {
    case "tool-invocation":
      return typeof v4.toolInvocation?.toolName === "string"
        ? toolInvocationToPart(v4.toolInvocation as ToolInvocation)
        : part;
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
 * A message of the v4 `data` role, which no longer exists: an assistant
 * message with a data part, as in the AI SDK's guide. v4 did not send these to
 * the model, and data parts are not sent either. v4 made the parts of such a
 * message from its `content`.
 */
function convertDataMessage(message: InputMessage, index: number): UIMessage {
  const { data, content, parts: _parts, ...rest } = message;
  const hasData = data !== undefined && data !== null;
  return {
    ...rest,
    id: message.id || `msg-${index}`,
    role: "assistant",
    ...(hasData && content !== undefined && { content }),
    parts: [{ type: "data-custom", data: hasData ? data : (content ?? null) }]
  } as UIMessage;
}

/**
 * Convert the v4 parts of a message that has parts. Left as they are, a tool
 * call or a file makes the next model call throw, and reasoning reaches the
 * model without its text. A message with no v4 part is returned by reference.
 */
function convertV4Parts(message: UIMessage): UIMessage {
  const parts = message.parts.map(convertV4Part) as UIMessage["parts"];
  return parts.every((part, i) => part === message.parts[i])
    ? message
    : { ...message, parts };
}

/**
 * Input message that could be in any format - using unknown for flexibility
 */
type InputMessage = {
  id?: string;
  role?: string;
  content?: unknown;
  reasoning?: string;
  toolInvocations?: unknown[];
  parts?: unknown[];
  [key: string]: unknown;
};

/**
 * Automatic message transformer following the blog post pattern
 * Handles comprehensive migration from AI SDK v4 to v5 format
 * @param message - Message in any legacy format
 * @param index - Index for ID generation fallback
 * @returns UIMessage in v5 format
 */
export function autoTransformMessage(
  message: UIMessage | InputMessage,
  index = 0
): UIMessage {
  if (message.role === "data") {
    return convertDataMessage(message as InputMessage, index);
  }

  // Already has parts: only v4 parts and malformed tool inputs need work
  if (isUIMessage(message)) {
    return normalizeToolPartInputs(convertV4Parts(message));
  }

  // Everything else the message holds (v4 attachments and annotations, say)
  // stays on it as it is: the stored original is deleted once it is converted.
  const {
    content,
    reasoning: _reasoning,
    toolInvocations: _toolInvocations,
    parts: _parts,
    ...rest
  } = (typeof message === "object" ? message : {}) as InputMessage;
  const parts: TransformMessagePart[] = [];

  // Handle reasoning transformation
  if (message.reasoning) {
    parts.push({
      type: "reasoning",
      text: message.reasoning
    });
  }

  // Handle tool invocations transformation
  if (message.toolInvocations && Array.isArray(message.toolInvocations)) {
    message.toolInvocations.forEach((inv: unknown) => {
      if (typeof inv === "object" && inv !== null && "toolName" in inv) {
        parts.push(toolInvocationToPart(inv as ToolInvocation));
      }
    });
  }

  // Handle corrupt array format: {role: "user", content: [{type: "text", text: "..."}]}
  if (Array.isArray(content)) {
    content.forEach((item: unknown) => {
      if (hasText(item)) {
        const itemObj = item as CorruptContentItem;
        parts.push({
          type: itemObj.type || "text",
          text: itemObj.text || ""
        });
      }
    });
  }

  // The text goes after reasoning and tool calls, the order of the AI SDK's
  // own v4 conversion
  // (https://ai-sdk.dev/docs/migration-guides/migration-guide-5-0-data).
  if (typeof content === "string" && content) {
    parts.push({ type: "text", text: content });
  }

  // Fallback: empty or unreadable content is all there is
  if (!parts.length && content !== undefined) {
    parts.push({
      type: "text",
      text: typeof content === "string" ? content : JSON.stringify(content)
    });
  }

  // If still no parts, create a default text part
  if (!parts.length) {
    parts.push({
      type: "text",
      text: typeof message === "string" ? message : JSON.stringify(message)
    });
  }

  return normalizeToolPartInputs({
    ...rest,
    ...(!isReadableContent(content) && { content }),
    id: message.id || `msg-${index}`,
    role: (message.role as UIMessage["role"]) || "user",
    parts: parts as UIMessage["parts"]
  });
}

/**
 * Legacy single message migration for backward compatibility.
 * @deprecated Use `autoTransformMessage` instead. Will be removed in the next major version.
 */
export function migrateToUIMessage(message: MigratableMessage): UIMessage {
  warnDeprecated(
    "migrateToUIMessage",
    "migrateToUIMessage() is deprecated. Use autoTransformMessage() instead. It will be removed in the next major version."
  );
  return autoTransformMessage(message as InputMessage);
}

/**
 * Automatic message transformer for arrays following the blog post pattern
 * @param messages - Array of messages in any format
 * @returns Array of UIMessages in v5 format
 */
export function autoTransformMessages(messages: unknown[]): UIMessage[] {
  return messages.map((msg, i) => autoTransformMessage(msg as InputMessage, i));
}

/**
 * Migrates an array of messages to UIMessage format (legacy compatibility).
 * @param messages - Array of messages in old or new format
 * @returns Array of UIMessages in the new format
 * @deprecated Use `autoTransformMessages` instead. Will be removed in the next major version.
 */
export function migrateMessagesToUIFormat(
  messages: MigratableMessage[]
): UIMessage[] {
  warnDeprecated(
    "migrateMessagesToUIFormat",
    "migrateMessagesToUIFormat() is deprecated. Use autoTransformMessages() instead. It will be removed in the next major version."
  );
  return autoTransformMessages(messages as InputMessage[]);
}

/**
 * Checks if any messages in an array need migration.
 * @param messages - Array of messages to check
 * @returns true if any messages are not in proper UIMessage format
 * @deprecated Migration is now automatic via `autoTransformMessages`. Will be removed in the next major version.
 */
export function needsMigration(messages: unknown[]): boolean {
  warnDeprecated(
    "needsMigration",
    "needsMigration() is deprecated. Migration is automatic via autoTransformMessages(). It will be removed in the next major version."
  );
  return messages.some((message) => {
    // If it's already a UIMessage, no migration needed
    if (isUIMessage(message)) {
      return false;
    }

    // Check for corrupt array format specifically
    if (isCorruptArrayMessage(message)) {
      return true;
    }

    // Check for legacy string format
    if (isLegacyMessage(message)) {
      return true;
    }

    // Any other format needs migration
    return true;
  });
}

/**
 * Analyzes the corruption types in a message array for debugging.
 * @param messages - Array of messages to analyze
 * @returns Statistics about corruption types found
 * @deprecated Migration is now automatic. Use this only for debugging legacy data. Will be removed in the next major version.
 */
export function analyzeCorruption(messages: unknown[]): {
  total: number;
  clean: number;
  legacyString: number;
  corruptArray: number;
  unknown: number;
  examples: {
    legacyString?: unknown;
    corruptArray?: unknown;
    unknown?: unknown;
  };
} {
  const stats = {
    total: messages.length,
    clean: 0,
    legacyString: 0,
    corruptArray: 0,
    unknown: 0,
    examples: {} as {
      legacyString?: unknown;
      corruptArray?: unknown;
      unknown?: unknown;
    }
  };

  for (const message of messages) {
    if (isUIMessage(message)) {
      stats.clean++;
    } else if (isCorruptArrayMessage(message)) {
      stats.corruptArray++;
      if (!stats.examples.corruptArray) {
        stats.examples.corruptArray = message;
      }
    } else if (isLegacyMessage(message)) {
      stats.legacyString++;
      if (!stats.examples.legacyString) {
        stats.examples.legacyString = message;
      }
    } else {
      stats.unknown++;
      if (!stats.examples.unknown) {
        stats.examples.unknown = message;
      }
    }
  }

  return stats;
}
