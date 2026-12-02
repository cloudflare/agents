export {
  applyChunkToParts,
  isReplayChunk,
  normalizeToolInput,
  type MessageParts,
  type MessagePart,
  type StreamChunkData
} from "./message-builder";

export { sanitizeMessage } from "../sessions/sanitize";
export {
  CONTINUE_CHECKPOINT_PROMPT,
  ensureValidContinueCheckpoint,
  withContinueCheckpoint,
  withoutContinueCheckpoint
} from "./continue-checkpoint";
export {
  REPLAY_CHUNK_BYTES,
  ROW_VALUE_BYTES
} from "../internal/platform-limits";

export { StreamAccumulator } from "./stream-accumulator";

export { originMessageIds } from "./origin-message-ids";

/** @internal How `AIChatAgent` and `Think` send chat frames. Not a public API. */
export { ChatFrames, frameText } from "./chat-frames";

/** @internal Host helpers for `AIChatAgent` and `Think`. Not a public API. */
export { truncateProviderToolPayloads } from "./provider-tool-payloads";

/**
 * @internal Shared text-segment separator for sibling streaming packages.
 */
export { TextSegmentJoiner } from "./text-segment-joiner";

export { createChatStreams, type SqlTaggedTemplate } from "./reply-stream";
export { storedAsFacet } from "../dynamic-agents/facet-flag";
export {
  createChatTurnTaskDefinition,
  currentTurnCheckpoint,
  runAppStart
} from "./turn-task";

/**
 * @internal The chat recovery job's task definition, for `AIChatAgent`. Not
 * a public API. See `recovery-task.ts`.
 */
export {
  CHAT_RECOVERY_TASK_NAME,
  createChatRecoveryTaskDefinition,
  type ChatRecoveryTaskHooks,
  type ChatRecoveryTaskInput
} from "./recovery-task";

/**
 * @internal Platform-failure classifier shared with the chat hosts'
 * queue-dispatch deferral (#1730); sibling-package support, not a public API.
 */
export { isDurableObjectResetError } from "../retries";

export {
  createToolsFromClientSchemas,
  type ClientToolSchema,
  type ClientToolExecutor
} from "./client-tools";

export { CHAT_MESSAGE_TYPES } from "./protocol";

export { MessageType } from "./wire-types";
export type { OutgoingMessage, IncomingMessage } from "./wire-types";

export {
  AgentToolProgressEmitter,
  type AgentToolRunState
} from "./agent-tools";

/**
 * @internal The request context a turn is stored with (its body and client
 * tools), for `AIChatAgent` and `Think`. Not a public API. See
 * `request-context.ts`.
 */
export {
  CHAT_REQUEST_CONTEXT_KEY,
  requestContextFromLegacy,
  storableRequestContext
} from "./request-context";

/**
 * @internal An agent-tool run as the child's chat turn on the chat module:
 * start, inspect, chunks, tail, progress, cancel, and the carry-forward of
 * a released version's run tables. Sibling-package support for
 * `@cloudflare/ai-chat`, not a public API. See `agent-tool-turns.ts`.
 */
export {
  agentToolProgressEmitter,
  agentToolRunMessages,
  AgentToolTails,
  agentToolTurnChunks,
  agentToolTurnId,
  agentToolTurnOf,
  cancelAgentToolTurn,
  noteAgentToolStop,
  carryForwardAgentToolRuns,
  inspectAgentToolTurn,
  reclaimAgentToolStreams,
  recordAgentToolProgress,
  RELEASED_AI_CHAT_AGENT_TOOL_TABLES,
  releasedAgentToolRunOfRequest,
  releasedAgentToolRunWaiting,
  startAgentToolTurn,
  tailAgentToolTurn
} from "./agent-tool-turns";
/** @internal The turn streaming in this isolate per session, to inject a chunk into. */
export { liveTurnsOf } from "./chat-host";
export { giveUpSealedTurn } from "./chat-host";
/** @internal The progress credits a host gave a turn (an agent-tool child it waits on streamed). */
export { progressCreditOf } from "./chat-host";

export {
  applyToolUpdate,
  applyToolPartUpdate,
  toolResultUpdate,
  toolApprovalUpdate,
  pausedExecutionUpdate,
  hasPendingToolInteraction,
  clientResolvableToolNames,
  unexecutedToolNames,
  type ToolPartUpdate
} from "./tool-state";

export { parseProtocolMessage } from "./parse-protocol";

export {
  reconcileMessages,
  reconcileOrphanPartial
} from "./message-reconciler";

export { keepStoredReplies } from "./stored-replies";

/**
 * @internal Shared transcript-repair primitive — flips interrupted tool calls
 * to a settled shape so a recovered turn's next provider call doesn't 400 with
 * `AI_MissingToolResultsError`. Sibling-package support for `@cloudflare/think`
 * and `@cloudflare/ai-chat`, not a public API. See `repair-transcript.ts`.
 */
export {
  replyIsEmpty,
  settleInterruptedReply,
  stripTrailingReasoning,
  unsettledToolCallIds,
  type RepairedTranscriptSink,
  type ReplyRemoval
} from "./repair-transcript";

/**
 * @internal What a turn settles before the model is called: the request
 * context a client request stores, and the before-turn transcript repair.
 * Sibling-package support, not a public API. See `before-turn.ts`.
 */
export {
  interruptedToolPartAsError,
  type BeforeTurnRepairResult
} from "./before-turn";

export type { OrphanPersistStore } from "./orphan-store";

/**
 * @internal Shared orphan-persist core — reconstruct an interrupted stream's
 * message and upsert it through an `OrphanPersistStore`. Sibling-package support
 * for `@cloudflare/think` and `@cloudflare/ai-chat`, not a public API. See
 * `orphan-persist.ts`.
 */

export { sendIfOpen } from "./connection";

export {
  createChatFiberSnapshot,
  wrapChatFiberSnapshot,
  unwrapChatFiberSnapshot,
  type ChatFiberSnapshot
} from "./recovery";

/**
 * @internal Shared chat-recovery engine internals — sibling-package support for
 * `@cloudflare/ai-chat` and `@cloudflare/think` (and the experimental
 * `tanstack-recovery` / `pi-recovery` adapters), not a public API. Everything in
 * the blocks below (`recovery-codec`, `recovery-incident`,
 * `stall-watchdog`) is `@internal`:
 * re-exported here only because those consumers import shared chat code through
 * the `agents/chat` entry point, never from the `agents` package root. See
 * `design/rfc-chat-recovery-foundation.md`.
 */
export {
  aiSdkRecoveryCodec,
  partialHasSettledToolResults
} from "./recovery-codec";

export {
  resolveChatRecoveryConfig,
  sweepStaleChatRecoveryIncidents,
  listActiveChatRecoveryIncidents,
  recordChatTerminal,
  clearChatTerminal,
  pendingChatTerminal,
  buildChatRecoveringFrame,
  setChatRecovering,
  AgentToolStreamProgressThrottle,
  CHAT_RECOVERY_INCIDENT_KEY_PREFIX,
  CHAT_RECOVERY_PROGRESS_KEY,
  CHAT_LAST_TERMINAL_KEY,
  DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS,
  type ChatTerminalRecord,
  type ChatRecoveryIncident
} from "./recovery-incident";

export { ChatStreamStalledError } from "./stall-watchdog";

export { abortReasonText, isTurnStopped, turnSignal } from "./turn-stop";

/**
 * What a model provider's error means for a chat turn. Sibling-package
 * support, not a public API.
 */
export {
  classifyProviderError,
  CONTEXT_OVERFLOW_PATTERN
} from "./provider-errors";

export { streamErrorText, uiMessageStreamSource } from "./reply-source";
export { ReplyStreams, type ReplyFlushState } from "./reply-stream";

export type {
  ChatResponseResult,
  ReplyAttachment,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryExhaustedContext,
  ChatRecoveryProgressContext,
  ChatRecoveryOptions,
  ResolvedChatRecoveryConfig,
  MessageConcurrency,
  SaveMessagesOptions,
  SaveMessagesResult,
  SkippedTurnReason
} from "./lifecycle";
export {
  MODEL_RECENT_WINDOW,
  truncateOlderMessages,
  truncateOlderToolResults,
  truncationKeepRecent,
  truncationStepSize
} from "./truncate-older-messages";
// The options of the two documented functions above.
export type {
  TruncateOptions,
  TruncateToolResultsOptions
} from "./truncate-older-messages";

export {
  clearRecentChatTerminals,
  recentChatTerminal,
  recordRecentChatTerminal
} from "./recent-terminals";
/**
 * Whether a host's broadcast reaches sockets it does not list yet (a
 * starting sub-agent). Sibling-package support, not a public API.
 */
export { broadcastReachesUnlistedSockets } from "../dynamic-agents/unlisted-sockets";

/**
 * @internal The chat module (CHAT-MODULE.md): the turn definition and the
 * functions a host calls. Sibling-package support for `@cloudflare/ai-chat`,
 * not a public API.
 */
export {
  CHAT_CLEARED,
  chatClientView,
  chatTurnDefinition,
  chatTurnStreamId,
  type ChatDeps,
  type ChatHost,
  type ChatTurnInput,
  type ChatTurnResult
} from "./chat-host";
export {
  cancelTurn,
  chatDispatch,
  endUnstarted,
  clearChat,
  forgetTab,
  stopAllTurns,
  resumeChat,
  submitTurn,
  type ChatArrival,
  type ChatLane
} from "./chat-functions";
export { planInterruptedTurn } from "./interrupted-turn";
export { runningChatTurn } from "./chat-host";
