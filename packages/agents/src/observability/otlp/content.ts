/**
 * Fitting a span's content under the backend's size limit, for any message
 * type a tracer converts to the OpenTelemetry GenAI conventions' shapes.
 *
 * Sizes are counted as Workers Observability counts them: the span's JSON,
 * in which content attributes (themselves JSON) are escaped again.
 */
import { TraceAttribute } from "../genai/attributes";
import type { AttributeValue } from "./otlp";
import {
  byteLength,
  escapedBytes,
  jsonBytes,
  measureJSON,
  type SizedJSON
} from "./sizing";
export { escapedBytes } from "./sizing";

const { GenAI, Cloudflare } = TraceAttribute;

/** The attribute keys the fitting reads and writes. */
const CONTENT_ATTR = {
  inputMessages: GenAI.InputMessages,
  outputMessages: GenAI.OutputMessages,
  systemInstructions: GenAI.SystemInstructions,
  toolDefinitions: GenAI.ToolDefinitions,
  omittedCount: Cloudflare.InputMessagesOmittedCount,
  omittedIndex: Cloudflare.InputMessagesOmittedIndex,
  toolNamesOnly: Cloudflare.ToolDefinitionsNamesOnly,
  toolArguments: GenAI.ToolCallArguments,
  toolResult: GenAI.ToolCallResult
} as const;

/** A message part, in the shapes `gen_ai.input.messages` and `gen_ai.output.messages` take. */
type Part =
  | { type: "text" | "reasoning"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments?: unknown }
  | { type: "tool_call_response"; id: string; response?: string }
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

/** Tool definitions cut to `type` and `name`, as the conventions record them by default. */
const namesOnly = (tools: readonly ToolDefinition[]): ToolDefinition[] =>
  tools.map(({ type, name }) => ({ type, name }));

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
/** The backend counts the decoded attribute plus a separator. */
function attributeBytes(key: string, value: AttributeValue) {
  if (typeof value === "object") {
    return (
      byteLength(
        JSON.stringify({
          key,
          value: {
            arrayValue: {
              values: value.map((stringValue) => ({ stringValue }))
            }
          }
        })
      ) + 1
    );
  }
  return (
    byteLength(JSON.stringify({ key, value: { stringValue: "" } })) +
    escapedBytes(String(value)) +
    1
  );
}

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

/** Convert only the part of the history needed to fit the span. */
export interface InputMessages<M> {
  /** Oldest first, as sent to the model. */
  messages: readonly M[];
  /** The message in the spec's shape, or undefined to leave it out. */
  convert: (message: M) => SemconvMessage | undefined;
  /** Optional cheap equivalent of convert(message) !== undefined. */
  counts?: (message: M) => boolean;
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
  [CONTENT_ATTR.inputMessages]?: string;
  [CONTENT_ATTR.systemInstructions]?: string;
  [CONTENT_ATTR.toolDefinitions]?: string;
  [CONTENT_ATTR.outputMessages]?: string;
  /**
   * How many input messages were left out to fit. They're always one run of messages, so a
   * reader can show the gap where it was: at `omitted_index`.
   */
  [CONTENT_ATTR.omittedCount]?: number;
  /** Where in `gen_ai.input.messages` the omitted messages were: before the message at it. */
  [CONTENT_ATTR.omittedIndex]?: number;
  /** The tool definitions had descriptions or parameters, cut to fit. */
  [CONTENT_ATTR.toolNamesOnly]?: boolean;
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
  json: string[];
  bytes: number;
  omittedBytes?: number;
}

// Groups are indivisible. Once one exceeds the entire span budget, retain
// only its original JSON byte count, including brackets and separators.
function append(group: Group, message: SemconvMessage, budget: number) {
  const json = measureJSON(message, budget - group.bytes) ?? "null";
  if (group.omittedBytes !== undefined) {
    group.omittedBytes += 1 + jsonBytes(json);
    return;
  }
  if (typeof json === "string") {
    group.bytes += escapedBytes(json) + 1;
    if (group.bytes <= budget) {
      group.json.push(json);
      return;
    }
  }
  group.omittedBytes = group.json.reduce(
    (n, item) => n + byteLength(item) + 1,
    2 + jsonBytes(json)
  );
  group.bytes = Infinity;
  group.json = [];
}

function messageAt<M>(input: InputMessages<M>, index: number) {
  const message = input.messages[index];
  return message === undefined ? undefined : input.convert(message);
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
    const message = messageAt(input, end);

    if (message === undefined) continue;

    if (group.bytes && message.role !== "tool") break;
    if (!group.bytes) group.start = end;
    append(group, message, limit);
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
    const message = messageAt(input, index);

    if (message === undefined) continue;
    append(group, message, limit);

    // A tool result's group goes on back to the call that asked for it.
    if (message.role === "tool") continue;
    group.start = index;
    group.json.reverse();
    yield group;
    group = { start: 0, json: [], bytes: 0 };
  }
  // The message at `end` isn't a tool result (the opening group stopped there), so no group
  // is left half read.
}

/** Count recordable messages in the omitted range. */
function countConverted<M>(
  input: InputMessages<M>,
  from: number,
  to: number
): number {
  let count = 0;

  for (let index = from; index < to; index++) {
    const message = input.messages[index];

    if (
      message !== undefined &&
      (input.counts
        ? input.counts(message)
        : input.convert(message) !== undefined)
    )
      count++;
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
 * back until they're over the budget by themselves, and no further.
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
    ? measureJSON([{ type: "text", content: content.instructions }], budget)
    : undefined;
  let output: SizedJSON | undefined;
  if (content.output?.length) {
    // Serialize each message independently: one malformed tool call must
    // not remove its siblings or change their array positions.
    const group: Group = { start: 0, json: [], bytes: 0 };
    for (const message of content.output) append(group, message, budget);
    output =
      group.omittedBytes === undefined
        ? jsonList(group.json)
        : { omittedBytes: group.omittedBytes };
  }
  const fullTools = content.tools?.length
    ? measureJSON(content.tools, budget)
    : undefined;
  const namedTools = content.tools?.length
    ? JSON.stringify(namesOnly(content.tools))
    : undefined;
  const size = (key: string, json: SizedJSON) =>
    typeof json === "string" ? attributeBytes(key, json) : Infinity;

  // The bytes left for input messages, once everything that's kept whatever happens is
  // counted: the span's other attributes, the instructions, the output, the input attribute's
  // own framing, and the tool definitions, full or cut.
  let fixed =
    spanBytes(name, attributes) +
    attributeBytes(CONTENT_ATTR.inputMessages, "[]");

  if (instructions)
    fixed += size(CONTENT_ATTR.systemInstructions, instructions);

  if (output) fixed += size(CONTENT_ATTR.outputMessages, output);

  const roomWith = (tools: SizedJSON | undefined) =>
    budget - fixed - (tools ? size(CONTENT_ATTR.toolDefinitions, tools) : 0);

  // Once anything is left out, the attributes that say what was (`omitted_count`,
  // `omitted_index`, `names_only`) take room too: as much as they can, whatever's left out.
  const markers =
    attributeBytes(CONTENT_ATTR.omittedCount, input.messages.length) +
    attributeBytes(CONTENT_ATTR.omittedIndex, input.messages.length) +
    attributeBytes(CONTENT_ATTR.toolNamesOnly, true);

  // The room for messages once tools are cut and the markers set, and the most any outcome can
  // have, which is also everything kept when that's larger: nothing needs counting past it.
  const room = roomWith(namedTools) - markers;
  const limit = Math.max(room, roomWith(fullTools));

  const opening = openingGroup(input, budget);
  // The later groups, newest first, until they're over the limit by themselves: nothing older
  // could fit beside them. The one that went over is read too, since it's kept if it's the
  // newest.
  const later: Group[] = [];
  let laterBytes = 0;
  let readAll = true;

  for (const group of laterGroups(input, opening.end, budget)) {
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
    tools: SizedJSON | undefined,
    withOpening: boolean,
    count: number
  ) => {
    const kept = later.slice(0, count).reverse();

    if (withOpening) kept.unshift(opening);
    const result: ContentAttributes = {};
    let notes: Set<string> | undefined;
    const record = (
      key: (typeof NOTED)[number],
      json: SizedJSON | undefined
    ) => {
      if (json === undefined) return;
      if (typeof json === "string") result[key] = json;
      else {
        result[key] = omittedNote(json.omittedBytes);
        (notes ??= new Set()).add(key);
      }
    };
    // Only the newest group is mandatory when it cannot fit by itself.
    const omittedBytes = kept[0]?.omittedBytes;
    if (omittedBytes !== undefined)
      record(CONTENT_ATTR.inputMessages, { omittedBytes });
    else {
      const messages = kept.flatMap((group) => group.json);
      if (messages.length)
        record(CONTENT_ATTR.inputMessages, jsonList(messages));
    }
    record(CONTENT_ATTR.systemInstructions, instructions);
    record(CONTENT_ATTR.toolDefinitions, tools);
    record(CONTENT_ATTR.outputMessages, output);

    // The messages between what's kept, which are left out whole: one run, so a reader can show
    // the gap where it was. Without the opening group, it's at the start.
    const oldestKept = later[count - 1]?.start ?? input.messages.length;
    const omitted =
      omittedBytes !== undefined
        ? 0
        : countConverted(input, withOpening ? opening.end : 0, oldestKept);

    if (omitted > 0) {
      result[CONTENT_ATTR.omittedCount] = omitted;
      result[CONTENT_ATTR.omittedIndex] = withOpening ? opening.json.length : 0;
    }

    if (tools !== fullTools) result[CONTENT_ATTR.toolNamesOnly] = true;

    return { result, notes };
  };

  // Everything, with the full tool definitions, when it fits.
  if (readAll && opening.bytes + laterBytes <= roomWith(fullTools))
    return fitted(fullTools, true, later.length).result;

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
const omittedNote = (bytes: number) =>
  JSON.stringify({
    omitted: "content exceeds trace span limit",
    bytes
  });

/** The content attributes step 4 may replace by their notes. */
const NOTED = [
  CONTENT_ATTR.inputMessages,
  CONTENT_ATTR.systemInstructions,
  CONTENT_ATTR.outputMessages,
  CONTENT_ATTR.toolDefinitions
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
  {
    result,
    notes: replaced = new Set()
  }: { result: ContentAttributes; notes?: Set<string> }
): ContentAttributes {
  while (spanBytes(name, { ...attributes, ...result }) > budget) {
    const largest = NOTED.filter(
      (key) => result[key] !== undefined && !replaced.has(key)
    ).sort(
      (a, b) => escapedBytes(result[b] ?? "") - escapedBytes(result[a] ?? "")
    )[0];

    if (largest === undefined) break;
    result[largest] = omittedNote(byteLength(result[largest] ?? ""));
    replaced.add(largest);

    if (largest === CONTENT_ATTR.inputMessages) {
      delete result[CONTENT_ATTR.omittedCount];
      delete result[CONTENT_ATTR.omittedIndex];
    }
  }

  return result;
}

/** `fitPayloads`' attributes: JSON, or a note of the size of a payload that didn't fit. */
export type PayloadAttributes = {
  [CONTENT_ATTR.toolArguments]?: string;
  [CONTENT_ATTR.toolResult]?: string;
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

  const fit = (key: string, json: SizedJSON) => {
    const room = left - attributeBytes(key, "");

    const kept =
      typeof json === "string" && escapedBytes(json, room) <= room
        ? json
        : JSON.stringify({
            omitted: "payload exceeds trace span limit",
            bytes: jsonBytes(json)
          });

    left -= attributeBytes(key, kept);

    return kept;
  };

  const result: PayloadAttributes = {};
  const args =
    payloads.arguments === undefined
      ? undefined
      : measureJSON(payloads.arguments, left);

  if (args !== undefined)
    result[CONTENT_ATTR.toolArguments] = fit(CONTENT_ATTR.toolArguments, args);

  if (payloads.result !== undefined)
    result[CONTENT_ATTR.toolResult] = fit(
      CONTENT_ATTR.toolResult,
      payloads.result
    );

  return result;
}
