/**
 * pi's messages in the OpenTelemetry GenAI conventions' shapes, and fitting
 * a span's content under the backend's size limit.
 *
 * Sizes are counted as Workers Observability counts them: the span's JSON,
 * in which content attributes (themselves JSON) are escaped again.
 */
import type {
  AssistantMessage,
  Message,
  StopReason,
  Usage
} from "@earendil-works/pi-ai";
import { TraceAttribute } from "../genai/attributes";
import type { Attributes, AttributeValue } from "./otlp";

const { GenAI, Cloudflare } = TraceAttribute;

/** The attribute keys this module and the tracer write. */
export const ATTR = {
  operationName: GenAI.OperationName,
  providerName: GenAI.ProviderName,
  agentName: GenAI.AgentName,
  agentId: GenAI.AgentID,
  conversationId: GenAI.ConversationID,
  requestModel: GenAI.RequestModel,
  responseModel: GenAI.ResponseModel,
  responseId: GenAI.ResponseID,
  finishReasons: GenAI.ResponseFinishReasons,
  inputTokens: GenAI.UsageInputTokens,
  outputTokens: GenAI.UsageOutputTokens,
  cacheReadTokens: GenAI.UsageCacheReadInputTokens,
  cacheCreationTokens: GenAI.UsageCacheCreationInputTokens,
  reasoningTokens: GenAI.UsageReasoningOutputTokens,
  inputMessages: GenAI.InputMessages,
  outputMessages: GenAI.OutputMessages,
  systemInstructions: GenAI.SystemInstructions,
  toolDefinitions: GenAI.ToolDefinitions,
  toolName: GenAI.ToolName,
  toolCallId: GenAI.ToolCallID,
  toolType: GenAI.ToolType,
  toolArguments: GenAI.ToolCallArguments,
  toolResult: GenAI.ToolCallResult,
  // The conventions have nothing for these: the Agents SDK's own namespace.
  cost: Cloudflare.UsageCost,
  // What `fitContent` left out to fit the span.
  omittedCount: Cloudflare.InputMessagesOmittedCount,
  omittedIndex: Cloudflare.InputMessagesOmittedIndex,
  toolNamesOnly: Cloudflare.ToolDefinitionsNamesOnly,
  // pi's own identifiers, so a span can be found in pi's transcript.
  piConversation: "pi.conversation.id",
  piTask: "pi.task.id",
  piResumed: "pi.resumed"
} as const;

/**
 * pi's stop reason as a conventions finish reason: a message's, or the
 * `stop` pi-ai's telemetry reports, which is the same value as a string.
 */
export function finishReason(stop: StopReason | string | undefined): string {
  switch (stop) {
    case "toolUse":
      return "tool_call";
    case "length":
      return "length";
    case "error":
    case "aborted":
      return "error";
    default:
      return "stop";
  }
}

/** Token counts as the conventions count them: `input_tokens` includes cached input. */
export type UsageTotals = Partial<Omit<Usage, "cost">> & {
  cost?: { total?: number };
};

export function usageAttributes(usage: UsageTotals | undefined): Attributes {
  if (!usage) return {};
  const input =
    (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return {
    [ATTR.inputTokens]: input,
    [ATTR.outputTokens]: usage.output ?? 0,
    [ATTR.cacheReadTokens]: usage.cacheRead,
    [ATTR.cacheCreationTokens]: usage.cacheWrite,
    [ATTR.reasoningTokens]: usage.reasoning,
    [ATTR.cost]: usage.cost?.total || undefined
  };
}

// ------------------------------------------------------------------ content

/** A message part, in the shapes `gen_ai.input.messages` and `gen_ai.output.messages` take. */
type Part =
  | { type: "text" | "reasoning"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | { type: "tool_call_response"; id: string; response: string }
  | { type: "blob"; modality: "image"; mime_type: string };

export type SemconvMessage = {
  role: string;
  parts: Part[];
  finish_reason?: string;
};

/** A tool a model request offered, in `gen_ai.tool.definitions`' shape. */
export type ToolDefinition = {
  type: "function";
  name: string;
  description?: string;
  parameters?: unknown;
};

const byteLength = (value: string) => new TextEncoder().encode(value).length;

export function textOf(
  content: string | readonly { type: string; text?: string }[]
): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

function parts(content: Message["content"]): Part[] {
  if (typeof content === "string")
    return content ? [{ type: "text", content }] : [];
  return content.flatMap((part): Part[] => {
    switch (part.type) {
      case "text":
        return part.text ? [{ type: "text", content: part.text }] : [];
      case "thinking":
        return part.thinking
          ? [{ type: "reasoning", content: part.thinking }]
          : [];
      case "toolCall":
        return [
          {
            type: "tool_call",
            id: part.id,
            name: part.name,
            arguments: part.arguments
          }
        ];
      case "image":
        // Never the bytes: a summary, as `agents/observability/ai` records media.
        return [{ type: "blob", modality: "image", mime_type: part.mimeType }];
      default:
        return [];
    }
  });
}

/** One pi-ai message in the conventions' shape, or none for system messages (they are instructions). */
export function semconvMessage(message: Message): SemconvMessage | undefined {
  switch (message.role) {
    case "system":
      return undefined;
    case "user":
      return { role: "user", parts: parts(message.content) };
    case "assistant":
      return {
        role: "assistant",
        parts: parts(message.content),
        finish_reason: finishReason(message.stopReason)
      };
    case "toolResult":
      return {
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: message.toolCallId,
            response: textOf(message.content)
          }
        ]
      };
  }
}

/** The output of one model response. */
export function outputMessages(message: AssistantMessage): SemconvMessage[] {
  return [
    {
      role: "assistant",
      parts: parts(message.content),
      finish_reason: finishReason(message.stopReason)
    }
  ];
}

/**
 * The prompt a request was sent with, rebuilt from its system messages: the
 * leading one's content and sections, with later messages replacing or
 * removing sections and adding or removing tools, as pi-ai applies them.
 */
export function systemPrompt(messages: readonly Message[]): {
  instructions: string | undefined;
  tools: ToolDefinition[];
} {
  let base = "";
  const sections = new Map<string, string>();
  const tools = new Map<string, ToolDefinition>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    const content = textOf(message.content);
    if (content) base = base ? `${base}\n\n${content}` : content;
    for (const [key, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(key);
      else sections.set(key, value);
    }
    for (const tool of message.toolsAdded ?? []) {
      tools.set(tool.name, {
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      });
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  const instructions = [base, ...sections.values()]
    .filter(Boolean)
    .join("\n\n");
  return {
    instructions: instructions || undefined,
    tools: [...tools.values()]
  };
}

function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Tool definitions as the conventions record them by default: `type` and
 * `name` only. They say that since tool definitions "could be large, it's
 * NOT RECOMMENDED to populate non-required properties by default", and only
 * `type` and `name` are required. Descriptions and parameter schemas are
 * recorded only when the ladder's `tools` allows it.
 */
export function toolNames(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map(({ type, name }) => ({ type, name }));
}

// -------------------------------------------------------------- span budget
//
// Workers Observability drops a GenAI span (one with `gen_ai.operation.name`,
// as all of ours are) whose JSON is 2,700,000 bytes or more, after answering
// the request with a 200, so nothing on our side hears of it. So content is
// recorded when a span
// ends, fitted with everything else the span carries by then: `fitContent()`
// for chat and invoke_agent spans, `fitPayloads()` for execute_tool spans.

/**
 * The span budget: Workers Observability's GenAI span limit
 * (2,700,000 bytes of the span's JSON), less a margin for what `spanBytes()`
 * estimates rather than counts: the span's framing, IDs, times and status.
 */
export const MAX_SPAN_BYTES = 2_695_000;

/**
 * A span's JSON besides its name and attributes: trace, span and parent IDs,
 * kind, start and end times, flags, and a status. The status message can
 * take up to 3,000 bytes more (`SpanRecord.fail`), which the margin in
 * `MAX_SPAN_BYTES` covers.
 */
const SPAN_FRAME_BYTES = 1024;
/**
 * Bytes a JSON text takes as an attribute's value in the span's JSON. Our content attributes
 * hold JSON, which the backend's `JSON.stringify(span)` escapes again, so every quote and
 * backslash in it counts twice.
 *
 * `limit` only saves work: a text with more characters than `limit` is over it (every
 * character takes at least a byte), so its length is returned without escaping it. A 5 MB tool
 * result isn't copied just to learn that it doesn't fit.
 */
export function escapedBytes(
  json: string,
  limit = Number.POSITIVE_INFINITY
): number {
  if (json.length > limit) return json.length;

  // Less the two quotes `JSON.stringify` puts around it.
  return byteLength(JSON.stringify(json)) - 2;
}

/** One attribute as the backend's decoded span holds it, `{"key":…,"value":{…}}`, and a comma. */
const attributeBytes = (key: string, value: AttributeValue) =>
  byteLength(
    JSON.stringify({
      key,
      value:
        typeof value === "object"
          ? {
              arrayValue: {
                values: value.map((item) => ({ stringValue: item }))
              }
            }
          : { stringValue: String(value) }
    })
  ) + 1;

type SpanAttributeValues = Readonly<Record<string, AttributeValue | undefined>>;

/** What a span with this name and these attributes counts towards `MAX_SPAN_BYTES`. */
export function spanBytes(
  name: string,
  attributes: SpanAttributeValues
): number {
  let bytes = SPAN_FRAME_BYTES + byteLength(JSON.stringify(name));

  for (const [key, value] of Object.entries(attributes))
    if (value !== undefined) bytes += attributeBytes(key, value);

  return bytes;
}

/**
 * Input messages as the host has them, with how to put each in the spec's shape. They're
 * converted only as `fitContent` reaches them; the ones it leaves out are converted only to be
 * counted, and never encoded.
 */
export interface InputMessages<M> {
  /** Oldest first, as sent to the model. */
  messages: readonly M[];
  /** The message in the spec's shape, or undefined to leave it out. */
  convert: (message: M) => SemconvMessage | undefined;
}

/** Messages already in the spec's shape. */
export const semconvInput = (
  messages: readonly SemconvMessage[]
): InputMessages<SemconvMessage> => ({
  messages,
  convert: (message) => message
});

/** What a chat or invoke_agent span records, kept as values until it ends so it's fitted. */
export interface SpanContent<M = SemconvMessage> {
  input?: InputMessages<M>;
  output?: readonly SemconvMessage[];
  instructions?: string;
  tools?: readonly ToolDefinition[];
}

/** `fitContent`'s attributes: JSON strings, as the conventions record them. */
export type ContentAttributes = {
  [ATTR.inputMessages]?: string;
  [ATTR.systemInstructions]?: string;
  [ATTR.toolDefinitions]?: string;
  [ATTR.outputMessages]?: string;
  /**
   * How many input messages were left out to fit. They're always one run of messages, so a
   * reader can show the gap where it was: at `omitted_index`.
   */
  [ATTR.omittedCount]?: number;
  /** Where in `gen_ai.input.messages` the omitted messages were: before the message at it. */
  [ATTR.omittedIndex]?: number;
  /** The tool definitions had descriptions or parameters, cut to fit. */
  [ATTR.toolNamesOnly]?: boolean;
};

const jsonList = (items: readonly string[]) => `[${items.join(",")}]`;

/**
 * Input messages that are kept or left out together: a message other than a tool result, and
 * the tool results after it, so a result is never kept without the call that asked for it.
 * The first message starts a group whatever it is, as in a history whose oldest calls were
 * compacted away.
 */
interface Group {
  /** The index of its first message in the host's list. */
  start: number;
  /** Each message's JSON, oldest first. */
  json: string[];
  /** What the messages add to the input attribute: each one escaped, and a comma. */
  bytes: number;
}

/** The message at `index` in the spec's shape and as JSON, or undefined if it's left out. */
function encodeAt<M>(input: InputMessages<M>, index: number) {
  const message = input.messages[index];
  const semconv = message === undefined ? undefined : input.convert(message);

  if (semconv === undefined) return undefined;

  return { role: semconv.role, json: stringify(semconv) ?? "null" };
}

/**
 * The opening group: the first message and the tool results after it. `end` is the index of
 * the message after it, where the later groups start. Each message is counted up to `limit`.
 */
function openingGroup<M>(
  input: InputMessages<M>,
  limit: number
): Group & { end: number } {
  const group: Group = { start: 0, json: [], bytes: 0 };
  let end = 0;

  for (; end < input.messages.length; end++) {
    const message = encodeAt(input, end);

    if (message === undefined) continue;

    if (group.json.length > 0 && message.role !== "tool") break;

    if (group.json.length === 0) group.start = end;
    group.json.push(message.json);
    group.bytes += escapedBytes(message.json, limit) + 1;
  }

  return { ...group, end };
}

/**
 * The groups from `end` on, newest first. A generator, so messages are converted and encoded
 * only as the caller asks for groups: it stops once they no longer fit, and older messages are
 * never encoded. Each message is counted up to `limit`.
 *
 * @yields Each group, its messages oldest first.
 */
function* laterGroups<M>(input: InputMessages<M>, end: number, limit: number) {
  let group: Group = { start: 0, json: [], bytes: 0 };

  for (let index = input.messages.length - 1; index >= end; index--) {
    const message = encodeAt(input, index);

    if (message === undefined) continue;
    group.json.unshift(message.json);
    group.bytes += escapedBytes(message.json, limit) + 1;

    // A tool result's group goes on back to the call that asked for it.
    if (message.role === "tool") continue;
    group.start = index;
    yield group;
    group = { start: 0, json: [], bytes: 0 };
  }
  // The message at `end` isn't a tool result (the opening group stopped there), so no group
  // is left half read.
}

/**
 * How many messages from `from` up to `to` the host would have recorded: those it converts.
 * They're converted again, but not encoded, only to be counted.
 */
function countConverted<M>(
  input: InputMessages<M>,
  from: number,
  to: number
): number {
  let count = 0;

  for (let index = from; index < to; index++) {
    const message = input.messages[index];

    if (message !== undefined && input.convert(message) !== undefined) count++;
  }

  return count;
}

/** How many of `groups`, newest first, fit together in `room` bytes. */
function fitting(groups: readonly Group[], room: number): number {
  let bytes = 0;

  for (const [count, group] of groups.entries()) {
    bytes += group.bytes;

    if (bytes > room) return count;
  }

  return groups.length;
}

/**
 * A span's content attributes, fitted with everything else it carries (`attributes`, set
 * before it ends) into `MAX_SPAN_BYTES`. Everything is kept when it fits. Otherwise:
 *
 * 1. Tool definitions are cut to `type` and `name`.
 * 2. The opening group is kept with as many of the newest groups as fit beside it, and the
 *    ones between go. The opening group is usually the task, and a history with a gap in the
 *    middle reads better than one that has lost its goal; `agents/observability/ai` keeps its
 *    first messages too.
 *    The conventions only ask that messages stay in the order they were sent.
 * 3. If not even the newest group fits beside the opening group, the opening group goes too,
 *    and as many of the newest groups as fit are kept.
 *
 * 4. If the span is still over the budget, which only the newest group, the output or the
 *    instructions can make it by themselves, the largest of the content attributes is replaced
 *    by a note of its size, as `fitPayloads()` does a payload, and the next, until it fits. So a
 *    fitted span is always sent, with its usage, status and finish reason.
 *
 * What's left out is said on the span: `omitted_count` input messages, before the message at
 * `omitted_index` in `gen_ai.input.messages`, and `names_only` when the tool definitions were
 * cut. The markers' room is set aside whenever anything is left out. No message is shortened:
 * an attribute is kept whole or replaced by its note.
 *
 * It encodes about the budget, not the history: the opening group, then groups from the newest
 * back until they're over the budget by themselves, and no further. The messages it leaves
 * out are only converted, to count them for `omitted_count`: about 0.05 µs a message.
 *
 * `budget` is for tests, which fit into less.
 */
export function fitContent<M>(
  name: string,
  attributes: SpanAttributeValues,
  content: SpanContent<M>,
  budget = MAX_SPAN_BYTES
): ContentAttributes {
  const input = content.input ?? { messages: [], convert: () => undefined };

  const instructions = content.instructions
    ? JSON.stringify([{ type: "text", content: content.instructions }])
    : undefined;

  const output = content.output?.length
    ? jsonList(content.output.map((message) => stringify(message) ?? "null"))
    : undefined;

  const fullTools = content.tools?.length
    ? JSON.stringify(content.tools)
    : undefined;
  const namedTools = content.tools?.length
    ? JSON.stringify(toolNames(content.tools))
    : undefined;

  // The bytes left for input messages, once everything that's kept whatever happens is
  // counted: the span's other attributes, the instructions, the output, the input attribute's
  // own framing, and the tool definitions, full or cut.
  let fixed =
    spanBytes(name, attributes) + attributeBytes(ATTR.inputMessages, "[]");

  if (instructions)
    fixed += attributeBytes(ATTR.systemInstructions, instructions);

  if (output) fixed += attributeBytes(ATTR.outputMessages, output);

  const roomWith = (tools: string | undefined) =>
    budget - fixed - (tools ? attributeBytes(ATTR.toolDefinitions, tools) : 0);

  // Once anything is left out, the attributes that say what was (`omitted_count`,
  // `omitted_index`, `names_only`) take room too: as much as they can, whatever's left out.
  const markers =
    attributeBytes(ATTR.omittedCount, input.messages.length) +
    attributeBytes(ATTR.omittedIndex, input.messages.length) +
    attributeBytes(ATTR.toolNamesOnly, true);

  // The room for messages once tools are cut and the markers set, and the most any outcome can
  // have, which is also everything kept when that's larger: nothing needs counting past it.
  const room = roomWith(namedTools) - markers;
  const limit = Math.max(room, roomWith(fullTools));

  const opening = openingGroup(input, limit);
  // The later groups, newest first, until they're over the limit by themselves: nothing older
  // could fit beside them. The one that went over is read too, since it's kept if it's the
  // newest.
  const later: Group[] = [];
  let laterBytes = 0;
  let readAll = true;

  for (const group of laterGroups(input, opening.end, limit)) {
    later.push(group);
    laterBytes += group.bytes;

    if (laterBytes > limit) {
      readAll = false;
      break;
    }
  }

  // The attributes, keeping the opening group or not and the newest `count` later groups, in
  // the order they were sent.
  const fitted = (
    tools: string | undefined,
    withOpening: boolean,
    count: number
  ) => {
    const kept = later.slice(0, count).reverse();

    if (withOpening) kept.unshift(opening);
    const messages = kept.flatMap((group) => group.json);
    const result: ContentAttributes = {};

    if (messages.length > 0) result[ATTR.inputMessages] = jsonList(messages);

    if (instructions) result[ATTR.systemInstructions] = instructions;

    if (tools) result[ATTR.toolDefinitions] = tools;

    if (output) result[ATTR.outputMessages] = output;

    // The messages between what's kept, which are left out whole: one run, so a reader can show
    // the gap where it was. Without the opening group, it's at the start.
    const oldestKept = later[count - 1]?.start ?? input.messages.length;
    const omitted = countConverted(
      input,
      withOpening ? opening.end : 0,
      oldestKept
    );

    if (omitted > 0) {
      result[ATTR.omittedCount] = omitted;
      result[ATTR.omittedIndex] = withOpening ? opening.json.length : 0;
    }

    if (tools !== fullTools) result[ATTR.toolNamesOnly] = true;

    return result;
  };

  // Everything, with the full tool definitions, when it fits.
  if (readAll && opening.bytes + laterBytes <= roomWith(fullTools))
    return fitted(fullTools, true, later.length);

  // From here on, tool definitions are cut to names (step 1). With no later groups, the
  // opening group is the newest, so it's kept.
  if (later.length === 0)
    return noted(name, attributes, budget, fitted(namedTools, true, 0));

  // Step 2: the opening group, and as many of the newest groups as fit beside it.
  const besideOpening = fitting(later, room - opening.bytes);

  if (besideOpening > 0)
    return noted(
      name,
      attributes,
      budget,
      fitted(namedTools, true, besideOpening)
    );

  // Step 3: as many of the newest groups as fit without it, and the newest even if it doesn't.
  return noted(
    name,
    attributes,
    budget,
    fitted(namedTools, false, Math.max(1, fitting(later, room)))
  );
}

/** What's kept in place of content that can't fit: a note of its size, as for a payload. */
const omittedNote = (json: string) =>
  JSON.stringify({
    omitted: "content exceeds trace span limit",
    bytes: byteLength(json)
  });

/** The content attributes step 4 may replace by their notes. */
const NOTED = [
  ATTR.inputMessages,
  ATTR.systemInstructions,
  ATTR.outputMessages,
  ATTR.toolDefinitions
] as const;

/**
 * Step 4: the content, with the largest of its attributes replaced by its note while the span
 * is over the budget. A note for the input messages replaces the markers of what was left out
 * of them.
 */
function noted(
  name: string,
  attributes: SpanAttributeValues,
  budget: number,
  content: ContentAttributes
): ContentAttributes {
  const result = { ...content };
  const replaced = new Set<string>();

  while (spanBytes(name, { ...attributes, ...result }) > budget) {
    const largest = NOTED.filter(
      (key) => result[key] !== undefined && !replaced.has(key)
    ).sort(
      (a, b) => escapedBytes(result[b] ?? "") - escapedBytes(result[a] ?? "")
    )[0];

    if (largest === undefined) break;
    result[largest] = omittedNote(result[largest] ?? "");
    replaced.add(largest);

    if (largest === ATTR.inputMessages) {
      delete result[ATTR.omittedCount];
      delete result[ATTR.omittedIndex];
    }
  }

  return result;
}

/** `fitPayloads`' attributes: JSON, or a note of the size of a payload that didn't fit. */
export type PayloadAttributes = {
  [ATTR.toolArguments]?: string;
  [ATTR.toolResult]?: string;
};

/**
 * An `execute_tool` span's arguments and result, fitted with its other attributes into
 * `MAX_SPAN_BYTES`: the arguments first, since they say what the call was, then the result in
 * what's left. A payload that doesn't fit is replaced by a note of its size: a payload can't be
 * cut and stay what the tool was given or gave back, so it's kept whole or not at all.
 * `budget` is for tests, which fit into less.
 */
export function fitPayloads(
  name: string,
  attributes: SpanAttributeValues,
  payloads: { arguments?: unknown; result?: string },
  budget = MAX_SPAN_BYTES
): PayloadAttributes {
  let left = budget - spanBytes(name, attributes);

  const fit = (key: string, json: string) => {
    const room = left - attributeBytes(key, "");

    const kept =
      escapedBytes(json, room) <= room
        ? json
        : JSON.stringify({
            omitted: "payload exceeds trace span limit",
            bytes: byteLength(json)
          });

    left -= attributeBytes(key, kept);

    return kept;
  };

  const result: PayloadAttributes = {};
  const args =
    payloads.arguments === undefined
      ? undefined
      : stringify(payloads.arguments);

  if (args !== undefined)
    result[ATTR.toolArguments] = fit(ATTR.toolArguments, args);

  if (payloads.result !== undefined)
    result[ATTR.toolResult] = fit(ATTR.toolResult, payloads.result);

  return result;
}
