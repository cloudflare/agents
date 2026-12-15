/** pi's messages in the OpenTelemetry GenAI conventions' shapes. */
import type {
  AssistantMessage,
  Message,
  StopReason,
  Usage
} from "@earendil-works/pi-ai";
import { TraceAttribute } from "../genai/attributes";
import type {
  InputMessages,
  SemconvMessage,
  ToolDefinition
} from "../otlp/content";
import type { Attributes } from "../otlp/otlp";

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

/** A message part, in the shapes `gen_ai.input.messages` and `gen_ai.output.messages` take. */
type Part = SemconvMessage["parts"][number];

export function textOf(
  content: string | readonly { type: string; text?: string }[]
): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

function parts(content: Message["content"], toolCalls = true): Part[] {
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
            ...(toolCalls && { arguments: part.arguments })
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

/** Count omitted history without reconstructing tool results. */
export function piInput(
  messages: readonly Message[],
  toolCalls: boolean,
  errors: boolean
): InputMessages<Message> {
  return {
    messages,
    convert: (message) => semconvMessage(message, toolCalls, errors),
    counts: (message) => message.role !== "system"
  };
}

export function semconvMessage(
  message: Message,
  toolCalls: boolean,
  errors: boolean
): SemconvMessage | undefined {
  switch (message.role) {
    case "system":
      return undefined;
    case "user":
      return { role: "user", parts: parts(message.content) };
    case "assistant":
      return {
        role: "assistant",
        parts: parts(message.content, toolCalls),
        finish_reason: finishReason(message.stopReason)
      };
    case "toolResult":
      return {
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: message.toolCallId,
            ...(toolCalls &&
              (!message.isError || errors) && {
                response: textOf(message.content)
              })
          }
        ]
      };
  }
}

/** The output of one model response. */
export function outputMessages(
  message: AssistantMessage,
  toolCalls: boolean
): SemconvMessage[] {
  return [
    {
      role: "assistant",
      parts: parts(message.content, toolCalls),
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
