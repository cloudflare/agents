import { redactBase64Replacer } from "../../core/base64-redaction";
import {
  byteLength,
  escapedBytes,
  jsonBytes,
  measureJSON
} from "../otlp/sizing";
import { TraceAttribute } from "../genai/attributes";
import type { TraceAttributes, TracerLimits } from "../tracing/tracer";
import type { AISDKRecording, MessageContentOptions } from "./recording";

// Two payload attributes plus scalar metadata stay under workerd's 64 KiB cap.
const MAX_ATTRIBUTE_BYTES = 28 * 1024;
const PROTECTED_HEAD_MESSAGES = 2;

function maxAttributeBytes(limits: TracerLimits | undefined): number {
  return limits?.maxAttributeBytes ?? MAX_ATTRIBUTE_BYTES;
}

type GenAIMessagePart = Record<string, unknown>;
type GenAIInputMessage = {
  readonly name?: string;
  readonly parts: GenAIMessagePart[];
  readonly role: string;
};
type GenAIOutputMessage = GenAIInputMessage & {
  readonly finish_reason: string;
};

function isInstruction(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "role" in message &&
    (message.role === "system" || message.role === "developer")
  );
}

function instructionAttributes(
  value: unknown,
  limits?: TracerLimits
): TraceAttributes {
  const parts: GenAIMessagePart[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry === "string") parts.push({ type: "text", content: entry });
    else if (isInstruction(entry)) {
      const message = formatInputMessage(entry, { includeToolCalls: false });
      if (message)
        parts.push(...message.parts.filter((part) => part.type === "text"));
    }
  }
  if (!parts.length) return {};
  const json = measureJSON(parts, maxAttributeBytes(limits));
  if (!json) return {};
  const bytes = jsonBytes(json);
  return {
    [TraceAttribute.GenAI.SystemInstructions]:
      typeof json === "string" && bytes <= maxAttributeBytes(limits)
        ? json
        : JSON.stringify({
            omitted: "system instructions exceed trace attribute limit",
            bytes
          })
  };
}

/** v7 supplies instructions separately; provider middleware sees them in the prompt. */
export function modelInputAttributes(
  value: unknown,
  recording: AISDKRecording,
  limits?: TracerLimits
): TraceAttributes {
  const enabled = recording.messages();
  const captureInstructions = recording.systemInstructions();
  if (
    (!enabled && !captureInstructions) ||
    typeof value !== "object" ||
    value === null
  )
    return {};
  const record = value as Record<string, unknown>;
  const messages = Array.isArray(record.prompt)
    ? record.prompt
    : Array.isArray(record.messages)
      ? record.messages
      : typeof record.prompt === "string"
        ? [{ role: "user", content: record.prompt }]
        : undefined;
  const instructions = captureInstructions
    ? instructionAttributes(
        record.instructions ?? record.system ?? messages?.filter(isInstruction),
        limits
      )
    : {};
  if (!enabled) return instructions;
  // Legacy storeMessages alone preserves the original provider prompt.
  const history = recording.newPolicy
    ? messages?.filter((m) => !isInstruction(m))
    : messages;
  const serialized = serializeMessages(
    history === undefined
      ? undefined
      : formatInputMessages(history, recording.messageOptions()),
    limits
  );
  return {
    ...instructions,
    [TraceAttribute.GenAI.InputMessages]: serialized.value,
    [TraceAttribute.Cloudflare.InputMessagesOmittedCount]:
      serialized.omittedCount,
    [TraceAttribute.Cloudflare.InputMessagesOmittedIndex]:
      serialized.omittedIndex
  };
}

export function outputMessageAttributes(
  value: unknown,
  enabled: boolean,
  limits?: TracerLimits,
  options: MessageContentOptions = {}
): TraceAttributes {
  if (!enabled || typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  const parts = outputParts(record, options);
  const finishReason = readFinishReason(record);
  return outputMessageAttributesFrom(
    parts.length > 0 || finishReason !== undefined
      ? [outputMessage(parts, finishReason)]
      : undefined,
    limits
  );
}

export function outputMessageAttributesFrom(
  messages: readonly unknown[] | undefined,
  limits?: TracerLimits
): TraceAttributes {
  return {
    [TraceAttribute.GenAI.OutputMessages]: serializeMessages(messages, limits)
      .value
  };
}

export function toolInputAttributes(
  value: unknown,
  enabled: boolean,
  limits?: TracerLimits
): TraceAttributes {
  return enabled
    ? {
        [TraceAttribute.GenAI.ToolCallArguments]: serializeToolPayload(
          value,
          limits
        )
      }
    : {};
}

export function toolOutputAttributes(
  value: unknown,
  enabled: boolean,
  limits?: TracerLimits
): TraceAttributes {
  return enabled
    ? {
        [TraceAttribute.GenAI.ToolCallResult]: serializeToolPayload(
          value,
          limits
        )
      }
    : {};
}

export function createStreamMessages(): {
  messages(
    finishReason?: string,
    options?: MessageContentOptions
  ): unknown[] | undefined;
  observe(chunk: unknown): void;
} {
  let text = "";
  let reasoning = "";
  const toolChunks: unknown[] = [];

  return {
    messages(finishReason, options = {}) {
      const toolParts = toolChunks
        .map((chunk) => formatMessagePart(chunk, options))
        .filter((part): part is GenAIMessagePart => part !== undefined);
      const parts = [
        ...(reasoning
          ? [{ type: "reasoning", content: reasoning } as GenAIMessagePart]
          : []),
        ...(text ? [{ type: "text", content: text } as GenAIMessagePart] : []),
        ...toolParts
      ];
      return parts.length > 0 || finishReason !== undefined
        ? [outputMessage(parts, finishReason)]
        : undefined;
    },
    observe(chunk) {
      if (typeof chunk !== "object" || chunk === null) return;
      const record = chunk as Record<string, unknown>;
      const delta = record.text ?? record.delta;
      if (record.type === "text-delta" && typeof delta === "string") {
        text += delta;
      } else if (
        record.type === "reasoning-delta" &&
        typeof delta === "string"
      ) {
        reasoning += delta;
      } else if (record.type === "tool-call" || record.type === "tool-result") {
        toolChunks.push(record);
      }
    }
  };
}

function formatInputMessages(
  messages: readonly unknown[],
  options: MessageContentOptions
): GenAIInputMessage[] {
  const formatted: GenAIInputMessage[] = [];
  for (const message of messages) {
    const next = formatInputMessage(message, options);
    if (next !== undefined) formatted.push(next);
  }
  return formatted;
}

function formatInputMessage(
  value: unknown,
  options: MessageContentOptions
): GenAIInputMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.role !== "string") return undefined;

  const rawParts = Array.isArray(record.parts)
    ? record.parts
    : Array.isArray(record.content)
      ? record.content
      : typeof record.content === "string"
        ? [record.content]
        : [];
  const parts = rawParts
    .map((part) => formatMessagePart(part, options))
    .filter((part): part is GenAIMessagePart => part !== undefined);
  const name = typeof record.name === "string" ? record.name : undefined;

  return {
    role: record.role,
    parts,
    ...(name !== undefined ? { name } : {})
  };
}

function outputParts(
  record: Record<string, unknown>,
  options: MessageContentOptions
): GenAIMessagePart[] {
  if (Array.isArray(record.content)) {
    return record.content
      .map((part) => formatMessagePart(part, options))
      .filter((part): part is GenAIMessagePart => part !== undefined);
  }

  const parts: GenAIMessagePart[] = [];
  appendReasoningParts(parts, record.reasoning);
  if (typeof record.text === "string" && record.text.length > 0) {
    parts.push({ type: "text", content: record.text });
  }
  if (Array.isArray(record.toolCalls)) {
    for (const toolCall of record.toolCalls) {
      const part = formatMessagePart(toolCall, options);
      if (part !== undefined) parts.push(part);
    }
  }
  return parts;
}

function appendReasoningParts(
  parts: GenAIMessagePart[],
  reasoning: unknown
): void {
  if (typeof reasoning === "string" && reasoning.length > 0) {
    parts.push({ type: "reasoning", content: reasoning });
    return;
  }
  if (!Array.isArray(reasoning)) return;

  for (const entry of reasoning) {
    if (typeof entry !== "object" || entry === null) continue;
    const text = (entry as Record<string, unknown>).text;
    if (typeof text === "string" && text.length > 0) {
      parts.push({ type: "reasoning", content: text });
    }
  }
}

function formatMessagePart(
  value: unknown,
  options: MessageContentOptions
): GenAIMessagePart | undefined {
  if (typeof value === "string") {
    return { type: "text", content: value };
  }
  if (typeof value !== "object" || value === null) return undefined;

  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string") return undefined;

  switch (record.type) {
    case "text":
    case "reasoning": {
      const content = record.content ?? record.text;
      return typeof content === "string"
        ? { type: record.type, content }
        : undefined;
    }
    case "tool-call":
    case "tool_call":
      return formatToolCall(record, options.includeToolCalls !== false);
    case "tool-result":
    case "tool_result":
    case "tool_call_response":
      return formatToolCallResponse(record, options);
    default:
      // The OTel schema permits extensible generic parts. Keep their type but
      // do not leak AI SDK-native property names into known semantic parts.
      return { type: record.type.replaceAll("-", "_") };
  }
}

function formatToolCall(
  record: Record<string, unknown>,
  includeToolCalls: boolean
): GenAIMessagePart | undefined {
  const name = record.name ?? record.toolName;
  if (typeof name !== "string") return undefined;
  const id = record.id ?? record.toolCallId;
  const args = record.arguments ?? record.input;

  return {
    type: "tool_call",
    ...(typeof id === "string" ? { id } : {}),
    name,
    ...(includeToolCalls && args !== undefined
      ? { arguments: parseJson(args) }
      : {})
  };
}

function formatToolCallResponse(
  record: Record<string, unknown>,
  options: MessageContentOptions
): GenAIMessagePart {
  const id = record.id ?? record.toolCallId;
  const rawResponse = record.response ?? record.output ?? record.result ?? null;
  // A failed tool's message can reappear in the next step's prompt.
  const isError =
    typeof rawResponse === "object" &&
    rawResponse !== null &&
    "type" in rawResponse &&
    (rawResponse.type === "error-text" || rawResponse.type === "error-json");
  const includeToolCalls =
    options.includeToolCalls !== false &&
    (!isError || options.includeErrors?.() !== false);

  return {
    type: "tool_call_response",
    ...(typeof id === "string" ? { id } : {}),
    ...(includeToolCalls ? { response: toolResponse(rawResponse) } : {})
  };
}

function toolResponse(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  switch (record.type) {
    case "text":
    case "error-text":
    case "json":
    case "error-json":
    case "content":
      return record.value ?? null;
    case "execution-denied":
      return {
        denied: true,
        ...(typeof record.reason === "string" ? { reason: record.reason } : {})
      };
    default:
      return value;
  }
}

type GenAIToolDefinition = {
  readonly type: string;
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
};

/**
 * `gen_ai.tool.definitions` for a model call's tools: prepared provider tool
 * arrays (`{ type, name, description, inputSchema }`) or a tool record
 * (`{ [name]: { description, inputSchema } }`). `tools` selects full
 * definitions; with it off, the conventions' type-and-name default is kept.
 */
export function toolDefinitionsAttributes(
  value: unknown,
  enabled: boolean,
  limits?: TracerLimits,
  options: { readonly namesOnly?: boolean } = {}
): TraceAttributes {
  if (!enabled) return {};
  const definitions = formatToolDefinitions(value);
  if (definitions.length === 0) return {};

  const namesOnly = options.namesOnly === true;
  const max = maxAttributeBytes(limits);
  let json = measureJSON(
    namesOnly ? definitions.map(toolNameOnly) : definitions,
    max
  );
  if (json === undefined) return {};

  let cut = false;
  if (typeof json !== "string" || byteLength(json) > max) {
    if (namesOnly) return {};
    cut = true;
    json = measureJSON(definitions.map(toolNameOnly), max);
    if (typeof json !== "string" || byteLength(json) > max) {
      return {};
    }
  }

  return {
    [TraceAttribute.GenAI.ToolDefinitions]: json,
    ...(cut
      ? { [TraceAttribute.Cloudflare.ToolDefinitionsNamesOnly]: true }
      : {})
  };
}

function toolNameOnly(definition: GenAIToolDefinition): {
  readonly type: string;
  readonly name: string;
} {
  return { type: definition.type, name: definition.name };
}

function formatToolDefinitions(value: unknown): GenAIToolDefinition[] {
  if (Array.isArray(value)) {
    const definitions: GenAIToolDefinition[] = [];
    for (const entry of value) {
      if (typeof entry !== "object" || entry === null) continue;
      const definition = formatToolDefinition(entry as Record<string, unknown>);
      if (definition !== undefined) definitions.push(definition);
    }
    return definitions;
  }
  if (typeof value !== "object" || value === null) return [];

  const definitions: GenAIToolDefinition[] = [];
  for (const [name, entry] of Object.entries(
    value as Record<string, unknown>
  )) {
    if (typeof entry !== "object" || entry === null) continue;
    const definition = formatToolDefinition(
      entry as Record<string, unknown>,
      name
    );
    if (definition !== undefined) definitions.push(definition);
  }
  return definitions;
}

function formatToolDefinition(
  record: Record<string, unknown>,
  fallbackName?: string
): GenAIToolDefinition | undefined {
  const name =
    typeof record.name === "string"
      ? record.name
      : typeof fallbackName === "string"
        ? fallbackName
        : undefined;
  if (name === undefined) return undefined;

  const type =
    typeof record.type === "string" && record.type.length > 0
      ? record.type
      : "function";
  const description =
    typeof record.description === "string" ? record.description : undefined;
  const parameters = toolParameters(record);

  return {
    type,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(parameters !== undefined ? { parameters } : {})
  };
}

function toolParameters(record: Record<string, unknown>): unknown {
  const schema = record.parameters ?? record.inputSchema ?? record.schema;
  if (typeof schema !== "object" || schema === null) return schema;
  const schemaRecord = schema as Record<string, unknown>;
  return schemaRecord.jsonSchema ?? schema;
}

function outputMessage(
  parts: GenAIMessagePart[],
  finishReason: string | undefined
): GenAIOutputMessage {
  return {
    role: "assistant",
    parts,
    // AI SDK normally always reports this. Keep the schema valid if a custom
    // provider omits it rather than emitting an output message without the
    // required field.
    finish_reason: normalizeFinishReason(finishReason ?? "unknown")
  };
}

function readFinishReason(record: Record<string, unknown>): string | undefined {
  const value = record.finishReason ?? record.finish_reason;
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return undefined;
  const unified = (value as Record<string, unknown>).unified;
  return typeof unified === "string" ? unified : undefined;
}

function normalizeFinishReason(value: string): string {
  switch (value) {
    case "content-filter":
      return "content_filter";
    case "tool-calls":
    case "tool_calls":
      return "tool_call";
    case "other":
    case "unknown":
      return "stop";
    default:
      return value;
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

type SerializedMessages = {
  readonly value?: string;
  readonly omittedCount?: number;
  readonly omittedIndex?: number;
};

function serializeMessages(
  messages: readonly unknown[] | undefined,
  limits: TracerLimits | undefined
): SerializedMessages {
  if (messages === undefined) return {};

  const max = maxAttributeBytes(limits);
  // Encode each message at most once. Protect the opening messages and
  // retain the newest contiguous suffix that fits, including JSON delimiters.
  const head: string[] = [];
  const tail: string[] = [];
  let remaining = max - 2;
  const take = (index: number, into: string[]) => {
    const json = measureJSON(messages[index], remaining);
    if (typeof json !== "string") return false;
    remaining -= byteLength(json) + (head.length + tail.length ? 1 : 0);
    if (remaining < 0) return false;
    into.push(json);
    return true;
  };
  for (let i = 0; i < Math.min(messages.length, PROTECTED_HEAD_MESSAGES); i++) {
    if (!take(i, head)) return {};
  }
  for (let i = messages.length - 1; i >= head.length; i--) {
    if (!take(i, tail)) break;
  }
  const omittedCount = messages.length - head.length - tail.length;
  const value = `[${head.concat(tail.reverse()).join(",")}]`;
  return limits !== undefined && omittedCount > 0
    ? { value, omittedCount, omittedIndex: PROTECTED_HEAD_MESSAGES }
    : { value };
}

/**
 * Payloads that fit are recorded exactly as `JSON.stringify` emits them.
 * Oversized payloads (typically screenshots or other images) are re-serialized
 * with base64 data replaced by a size summary, so the surrounding result is
 * still reviewable. If that still doesn't fit, a small marker records that a
 * payload existed rather than leaving the attribute indistinguishable from
 * `storeTools: false`. Values JSON cannot serialize record nothing, as before.
 */
function serializeToolPayload(
  value: unknown,
  limits: TracerLimits | undefined
): string | undefined {
  const max = maxAttributeBytes(limits);
  // Shrink individual oversize strings before materializing the JSON. Defer
  // "data" to the parsed copy: screenshot redaction reads sibling fields,
  // which could be getters on the original object.
  let saved = 0;
  let omitted = false;
  let json: string;
  try {
    json = JSON.stringify(value, (key, item: unknown) => {
      if (typeof item !== "string" || item.length <= max || key === "data")
        return item;
      const replacement = redactBase64Replacer.call({}, key, item);
      if (replacement === item) {
        omitted = true;
        saved += escapedBytes(item);
        return "";
      }
      saved += escapedBytes(item) - escapedBytes(String(replacement));
      return replacement;
    });
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  const bytes = byteLength(json) + saved;
  if (bytes <= max) return json;

  // Re-serialize the parsed JSON, not the original value, so tool-defined
  // toJSON methods and getters run only once.
  const redacted = omitted
    ? undefined
    : JSON.stringify(JSON.parse(json), redactBase64Replacer);
  return redacted !== undefined && byteLength(redacted) <= max
    ? redacted
    : JSON.stringify({
        omitted: "tool payload exceeds trace attribute limit",
        // The original payload's size, not the redacted size.
        bytes
      });
}
