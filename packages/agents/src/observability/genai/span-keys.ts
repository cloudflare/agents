// Keep the shared OTLP keys independent of the AI SDK projection.
export const ErrorType = "error.type";
export const Cloudflare = {
  UsageCost: "cloudflare.agents.usage.cost",
  /** How many input messages were left out to fit a span's size limit. */
  InputMessagesOmittedCount: "cloudflare.agents.input.messages.omitted_count",
  /** Where in `gen_ai.input.messages` the omitted messages were. */
  InputMessagesOmittedIndex: "cloudflare.agents.input.messages.omitted_index",
  /** Tool definitions were cut to `type` and `name` to fit a span's size limit. */
  ToolDefinitionsNamesOnly: "cloudflare.agents.tool.definitions.names_only"
} as const;

/**
 * An MCP request. `mcp.*` is from the OpenTelemetry MCP semantic conventions;
 * `cloudflare.mcp.*` is what they have no attribute for.
 */
export const MCP = {
  MethodName: "mcp.method.name",
  ProtocolVersion: "mcp.protocol.version",
  SessionID: "mcp.session.id",
  /** The tool's own name: `gen_ai.tool.name` is the one the model called. */
  ToolName: "cloudflare.mcp.tool.name",
  ClientName: "cloudflare.mcp.client.name",
  ClientVersion: "cloudflare.mcp.client.version",
  /** The name the server gives itself, not the one it was registered under. */
  ServerName: "cloudflare.mcp.server.name",
  ServerVersion: "cloudflare.mcp.server.version",
  Outcome: "cloudflare.mcp.outcome",
  /** Bytes of the result, as JSON. */
  ResponseSize: "cloudflare.mcp.response.size"
} as const;

export const RPC = {
  RequestID: "jsonrpc.request.id",
  StatusCode: "rpc.status_code"
} as const;

export const Network = {
  ServerAddress: "server.address",
  ServerPort: "server.port",
  Transport: "network.transport",
  ProtocolName: "network.protocol.name"
} as const;

export const GenAI = {
  OperationName: "gen_ai.operation.name",
  ProviderName: "gen_ai.provider.name",
  AgentName: "gen_ai.agent.name",
  AgentID: "gen_ai.agent.id",
  ConversationID: "gen_ai.conversation.id",
  RequestModel: "gen_ai.request.model",
  ResponseModel: "gen_ai.response.model",
  ResponseID: "gen_ai.response.id",
  ResponseFinishReasons: "gen_ai.response.finish_reasons",
  UsageInputTokens: "gen_ai.usage.input_tokens",
  UsageOutputTokens: "gen_ai.usage.output_tokens",
  UsageCacheReadInputTokens: "gen_ai.usage.cache_read.input_tokens",
  UsageCacheCreationInputTokens: "gen_ai.usage.cache_creation.input_tokens",
  UsageReasoningOutputTokens: "gen_ai.usage.reasoning.output_tokens",
  InputMessages: "gen_ai.input.messages",
  OutputMessages: "gen_ai.output.messages",
  SystemInstructions: "gen_ai.system_instructions",
  ToolDefinitions: "gen_ai.tool.definitions",
  ToolName: "gen_ai.tool.name",
  ToolCallID: "gen_ai.tool.call.id",
  ToolType: "gen_ai.tool.type",
  ToolCallArguments: "gen_ai.tool.call.arguments",
  ToolCallResult: "gen_ai.tool.call.result"
} as const;
