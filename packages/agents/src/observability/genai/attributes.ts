/**
 * Local trace attribute keys used by the Cloudflare GenAI projection.
 *
 * `gen_ai.*` keys follow OpenTelemetry GenAI semantic conventions where they
 * exist (Development status — tracked so spec churn stays an internal edit;
 * none of these constants are exported from the package). Keys with no
 * semconv home live under the `cloudflare.agents.*` vendor namespace — never
 * bare top-level keys, never `ai.*` (the Vercel AI SDK's de-facto namespace).
 */
import { Cloudflare, ErrorType, GenAI } from "./span-keys";

export const TraceAttribute = {
  Cloudflare: {
    ...Cloudflare,
    AIGatewayLogID: "cloudflare.ai_gateway.log.id",
    IntegrationName: "cloudflare.agents.integration.name",
    MetadataPrefix: "cloudflare.agents.metadata.",
    OperationName: "cloudflare.agents.operation.name",
    ResponseFinishReason: "cloudflare.agents.response.finish_reason",
    RuntimeContextPrefix: "cloudflare.agents.runtime_context.",
    ToolApprovalState: "cloudflare.agents.tool.approval.state",
    ToolCount: "cloudflare.agents.tool.count",
    TurnAdmission: "cloudflare.agents.turn.admission",
    TurnChannel: "cloudflare.agents.turn.channel",
    TurnContinuation: "cloudflare.agents.turn.continuation",
    TurnGeneration: "cloudflare.agents.turn.generation",
    TurnRequestID: "cloudflare.agents.turn.request_id",
    TurnTrigger: "cloudflare.agents.turn.trigger",
    UsageTotalTokens: "cloudflare.agents.usage.total_tokens"
  },
  General: {
    ErrorType,
    UserID: "user.id"
  },
  GenAI: {
    ...GenAI,
    AgentVersion: "gen_ai.agent.version",
    OperationNameValueChat: "chat",
    OperationNameValueExecuteTool: "execute_tool",
    OperationNameValueInvokeAgent: "invoke_agent",
    OutputType: "gen_ai.output.type",
    RequestFrequencyPenalty: "gen_ai.request.frequency_penalty",
    RequestMaxTokens: "gen_ai.request.max_tokens",
    RequestPresencePenalty: "gen_ai.request.presence_penalty",
    RequestSeed: "gen_ai.request.seed",
    RequestStream: "gen_ai.request.stream",
    RequestTemperature: "gen_ai.request.temperature",
    RequestTopK: "gen_ai.request.top_k",
    RequestTopP: "gen_ai.request.top_p",
    ResponseTimeToFirstChunk: "gen_ai.response.time_to_first_chunk"
  }
} as const;
