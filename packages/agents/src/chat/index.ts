export {
  applyChunkToParts,
  isReplayChunk,
  normalizeToolInput,
  type MessageParts,
  type MessagePart,
  type StreamChunkData
} from "./message-builder";

export { sanitizeMessage, byteLength } from "../sessions/sanitize";
export {
  CONTINUE_CHECKPOINT_MESSAGE_ID,
  CONTINUE_CHECKPOINT_PROMPT,
  ensureValidContinueCheckpoint,
  withContinueCheckpoint,
  withoutContinueCheckpoint
} from "./continue-checkpoint";
export {
  KV_DELETE_MAX_KEYS,
  MAX_BOUND_PARAMS,
  REPLAY_CHUNK_BYTES,
  ROW_VALUE_BYTES
} from "../internal/platform-limits";

export { StreamAccumulator } from "./stream-accumulator";

export { TurnLane } from "./turn-lane";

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
 * @internal Durable admission of client requests, for `AIChatAgent` and
 * `Think`. Not a public API. See `admissions.ts`.
 */
export {
  chatRecoveryNames,
  newUserMessageIds,
  takeReleasedChatAdmissions,
  type ChatAdmissionRecord
} from "./admissions";

/**
 * @internal Running one chat turn as a durable fiber, for `AIChatAgent` and
 * `Think`. Not a public API. See `turn-fiber.ts`.
 */
export { ChatTurnFibers } from "./turn-fiber";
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
export { isPlatformFailure, isDurableObjectResetError } from "../retries";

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

export { addContinuationTarget } from "./continuation-state";

/**
 * @internal Shared pre-stream-turn tracker (#1784) — represents the window
 * between a turn being accepted and its resumable stream starting so a
 * reconnecting client keeps waiting instead of giving up. Sibling-package
 * support for `@cloudflare/ai-chat` and `@cloudflare/think`, not a public API.
 * See `pre-stream-turns.ts`.
 */

export type { ToolInteractionOutcome } from "./continuation-state";

/**
 * @internal The auto-continuation turn's lifecycle, from fire to settle.
 * `ChatTurns` exposes each function as a method. Not a public API. See
 * `continuation-turn.ts`.
 */
export { type ContinuationTurn } from "./continuation-turn";

/**
 * @internal The report of a turn that failed before it streamed, for a
 * client request and a continuation. Not a public API. See
 * `turn-failure.ts`.
 */
export { type TurnFailureHost } from "./turn-failure";

/**
 * @internal The turn core shared by `@cloudflare/ai-chat` and
 * `@cloudflare/think`: the turn queue, abort registry, submit concurrency,
 * continuation slots and barrier, pre-stream set and tool-result apply chain,
 * with the rules that tie them together. Not a public API. See
 * `chat-turns.ts` and `design/chat-turn-core.md`.
 */
export {
  CHAT_REQUEST_CONTEXT_KEY,
  requestContextFromLegacy,
  storableRequestContext
} from "./request-context";
export { ChatTurns, type ClientChatRequest } from "./chat-turns";

/**
 * @internal A turn the server starts itself (`saveMessages`,
 * `continueLastTurn`, a retry), run through `ChatTurns.runServerTurn`. Not a
 * public API. See `server-turn.ts`.
 */
export {
  pinnedOr,
  prepareTurnMessages,
  toSaveMessagesResult,
  type PinnedTurnContext,
  type ServerChatTurn,
  type ServerTurnStatus
} from "./server-turn";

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

/**
 * @internal The life of an agent-tool run on the child agent, shared by
 * `@cloudflare/ai-chat` and `@cloudflare/think`: start, the bound request
 * id, cancel, the terminal status, and the reconcile of a run an earlier
 * isolate started. Not a public API. See `agent-tool-runs.ts`.
 */
export { AgentToolRuns, type AgentToolStreams } from "./agent-tool-runs";
export { createAgentToolRunStore } from "./agent-tool-run-store";

/**
 * @internal Small async control-flow helpers shared by the chat hosts
 * (`@cloudflare/ai-chat` and `@cloudflare/think`), not a public API. See
 * `async-helpers.ts`.
 */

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
  dispatchChatProtocol,
  rejectionMessage,
  releaseChatConnection,
  type ChatProtocolHost,
  type ParsedChatRequest
} from "./protocol-dispatch";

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
 * the five blocks below (`recovery-codec`, `resume-handshake`,
 * `recovery-incident`, `recovery-engine`, `stall-watchdog`) is `@internal`:
 * re-exported here only because those consumers import shared chat code through
 * the `agents/chat` entry point, never from the `agents` package root. See
 * `design/rfc-chat-recovery-foundation.md`.
 */
export { aiSdkRecoveryCodec } from "./recovery-codec";

export { ResumeHandshake } from "./resume-handshake";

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

export {
  ChatRecoveryEngine,
  runChatRecoveryExhaustion,
  retryAfterSeconds,
  chatRecoveryProgressReader,
  chatRecoveryStorageAdapter,
  type ChatRecoveryAttemptScope,
  type ChatRecoveryAttemptInput,
  type ChatRecoveryScheduleCallback,
  type ChatRecoveryAdapter,
  type ChatFiberWakeHooks,
  type ResolvedRecoveryStream
} from "./recovery-engine";

export { type StreamInterruptionOutcome } from "./recovery-route";

export { type RecoveryLeafCheck } from "./recovery-attempt";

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

export {
  LiveReply,
  pumpReply,
  TransientChatStreamError,
  type ReplyPumpHost,
  type ReplyResult
} from "./reply-pump";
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

export {
  clearRecentChatTerminals,
  recentChatTerminal,
  recordRecentChatTerminal
} from "./recent-terminals";

/** @internal The SDK's one backoff formula, for `Think`. Not a public API. */
export { backoffDelay } from "../retries";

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
