import { defaultAttachmentText, deliverReplyAttachments } from "./attachments";
import {
  type ActionApprovalDescriptor,
  type Action,
  type ActionAuthorizationContext,
  type ActionAuthorizationDecision,
  type ActionPermissionSpec,
  type CompiledActionMetadata,
  type ReplyAttachment,
  type NormalizedActionAuthorization
} from "./actions";
import { runLedgeredAction } from "./action-run";
import { turnTraceOf } from "./turn-trace";
import { truncatePausedExecutionOutput } from "./tools/execute";
import {
  Agent,
  type AgentContext,
  type Connection,
  type ConnectionContext,
  type FiberRecoveryContext,
  type SubAgentClass,
  type WSMessage,
  callable,
  isPlatformTransientError,
  __DO_NOT_USE_WILL_BREAK__agentContext as agentContext,
  type AgentToolLifecycleResult,
  type AgentToolMilestone,
  type AgentToolProgress,
  type AgentToolRunInfo,
  type AgentToolRunInspection,
  type AgentToolStoredChunk
} from "agents";
import {
  CHAT_LAST_TERMINAL_KEY,
  CHAT_REQUEST_CONTEXT_KEY,
  recordRecentChatTerminal,
  type ChatTerminalRecord,
  DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS,
  requestContextFromLegacy,
  storableRequestContext,
  unwrapChatFiberSnapshot,
  interruptedToolPartAsError,
  sweepStaleChatRecoveryIncidents,
  CHAT_MESSAGE_TYPES,
  buildChatRecoveringFrame,
  setChatRecovering,
  unexecutedToolNames,
  type ChatRecoveryConfig,
  type ChatRecoveryContext,
  type ChatRecoveryExhaustedContext,
  type ChatRecoveryOptions,
  classifyProviderError,
  runningChatTurn,
  truncateOlderMessages,
  truncateOlderToolResults,
  truncationKeepRecent,
  AgentToolStreamProgressThrottle,
  progressCreditOf,
  partialHasSettledToolResults,
  type ChatResponseResult,
  type SaveMessagesOptions,
  type SaveMessagesResult,
  AgentToolProgressEmitter,
  agentToolTurnChunks,
  agentToolTurnId,
  agentToolTurnOf,
  noteAgentToolStop,
  carryForwardAgentToolRuns,
  ReplyStreams,
  chatDispatch,
  createToolsFromClientSchemas,
  forgetTab,
  inspectAgentToolTurn,
  liveTurnsOf,
  recordAgentToolProgress,
  releasedAgentToolRunOfRequest,
  resumeChat,
  startAgentToolTurn,
  tailAgentToolTurn,
  type ChatArrival,
  type MessageConcurrency
} from "agents/chat";
import {
  ThinkChat,
  ThinkHarness,
  type ThinkErrorClass,
  type ThinkOperationResult,
  type ThinkOperationStatus,
  type ThinkStreamCallback,
  type ThinkToolCallDecision,
  type ThinkTurnConfig,
  type ThinkTurnContext
} from "agents/harness/think";
import {
  convertToModelMessages,
  getToolName,
  isToolUIPart,
  jsonSchema,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type Tool,
  type ToolSet,
  type TypedToolCall,
  type UIMessage,
  type UIMessageChunk
} from "ai";
import { ThinkModelResolver } from "./model";
import { type RecoveredReplyPost } from "./messengers/recovered-reply";
import {
  releasedReplies,
  type ReleasedReplies
} from "./harness/released-replies";
import {
  DEFAULT_MESSENGER_CONCURRENCY,
  type MessengerConcurrency,
  type MessengerContext,
  type MessengerDeliverySurface,
  type MessengerThinkTarget,
  type ThinkMessengers
} from "./messengers";
import {
  resolveChannels,
  type ChannelContext,
  type NormalizedChannelDefinition,
  type ThinkChannels
} from "./channels";
import {
  deliverChannelNotice,
  resolveChannelContext
} from "./channels/runtime";
import {
  channelFromMessages,
  stampTurnContext,
  turnMetadataFromMessages
} from "./turn-metadata";
import {
  type ActiveTurn,
  type DeliverNoticeOptions,
  type ChatErrorContext,
  type ContextOverflowConfig,
  type ExtensionConfig,
  type MessageMetadataCallback,
  type OnStartDegradation,
  type AddMessagesOptions,
  type ChatErrorClassification,
  type RunTurnOptions,
  type RunTurnStream,
  type RunTurnSubmit,
  type RunTurnWait,
  type TurnResult,
  type ChatOptions,
  type ChunkContext,
  type PrepareStepContext,
  type StepConfig,
  type StepContext,
  type StreamCallback,
  type ThinkModel,
  type ToolCallContext,
  type ToolCallDecision,
  type ToolCallResultContext,
  type TurnConfig,
  type TurnContext,
  type TurnInputMessages,
  type TurnTrigger
} from "./turn-types";
import {
  messengerChannels,
  type ThinkMessengerChannels
} from "./harness/messenger-channels";
import {
  reconcileScheduledTasks,
  type ThinkScheduledTasks
} from "./scheduled-tasks";
import { Workspace, type WorkspaceStub } from "@cloudflare/computer";
import { workspaceExtension } from "./harness/extensions/workspace";
import { fetchExtension } from "./harness/extensions/fetch";
import { skillsExtension } from "./harness/extensions/skills";
import { sandboxedExtensions } from "./harness/extensions/sandboxed";
import { actionsExtension } from "./harness/extensions/actions";
import {
  actionApprovalInputErrorEnvelope,
  actionErrorEnvelope,
  compileActionTools,
  prepareActionOutputForModel,
  normalizeActionAuthorization,
  resolveActionPermissions,
  type ActionToolHost
} from "./action-tools";
import {
  createEffectState,
  decisionIdOf,
  DECISION_TASK,
  decisionRunId,
  isPendingDecision,
  parkDecision,
  pendingDecisions,
  migrateLegacyActionRecords,
  releasedActionRows,
  registerDecisionTask,
  registerEffectTask,
  stableStringify,
  sweepDecisions,
  sweepEffects,
  type DecisionInput,
  type DecisionVerdict
} from "./action-ledger";
import {
  dropGenerationAfterToolCall,
  executionToolCallIn
} from "./execution-parts";
import {
  type CodemodeRuntimeHandle,
  type PendingAction
} from "@cloudflare/codemode";
import { ReplyAttachments } from "./reply-attachments";
import {
  callThinkHostApi,
  createThinkHostApi,
  type ThinkHostApi,
  type ThinkHostOperation
} from "./extensions/host-api";
import { type ExtensionManager } from "./extensions/manager";
import {
  createThinkExtensionManager,
  loadThinkExtensions,
  ThinkExtensionHooks
} from "./extensions/wiring";
import { ThinkSkills } from "./skills-runtime";
import { declaredOverrides } from "./overrides";
import { type SkillScriptRunner, type SkillSource } from "agents/skills";
import {
  CONTEXT_REMINDER_MESSAGE_ID,
  FIBER_TASK,
  legacyFiberOpen,
  SUPERSEDED_BY,
  GAVE_UP_TEXT_MAX,
  TURN_NOT_CONTINUED,
  legacyFiberSnapshot,
  legacyOpenFibers,
  mcpConnectionsExtension,
  mcpExtension,
  registerDeliverySink,
  sendDelivery
} from "agents/internal";
import {
  WORKFLOW_NOTIFICATION_SINK,
  legacyWorkflowNotification,
  sendWorkflowNotification,
  workflowNotificationSink,
  workflowPromptContext
} from "./workflow-notifications";
import {
  THINK_FINAL_ANSWER_TOOL_NAME,
  thinkFinalAnswerInstruction,
  withoutFinalAnswerParts
} from "./inference/structured-output";
import {
  admittedSubmissionMetadata,
  SKIPPED_BY_RESET,
  SUBMISSION_MESSAGES_INVALID,
  submissionOutputFits,
  submissionOutputTooLarge,
  SUBMISSION_PROGRESS_KEY,
  cancelReason,
  legacySubmissionAnswer,
  legacySubmissionAppMetadata,
  isTerminalSubmissionStatus,
  SubmissionStatusQueue,
  TERMINAL_SUBMISSION_STATUSES,
  type DeleteSubmissionsOptions,
  type LegacySubmissionRow,
  type ListSubmissionsOptions,
  type ThinkSubmissionStatus,
  type CancelSubmissionResult,
  type WaitForSubmissionOptions,
  type SubmitMessagesResult,
  type ThinkSubmissionInspection
} from "./submissions";
import { type TaskJson, type TaskStatus } from "agents/tasks";
import { type CreateFetchToolsOptions } from "./tools/fetch";
import {
  isLocalWorkspace,
  type ThinkWorkspace,
  WorkspaceFiles
} from "./workspace-files";
import { ThinkSession } from "./session";
import { tableExists, ThinkConfigStore } from "./config-store";
import { DEFAULT_SYSTEM_PROMPT, systemPromptForTurn } from "./system-prompt";
import {
  isCompactionMessage,
  type Session,
  type SessionMessage,
  type Sessions
} from "agents/sessions";
import type { Streams } from "agents/streams";
import {
  MediaEvictionPasses,
  resolveMediaEvictionConfig,
  type MediaEvictionConfig
} from "./media-eviction";
import {
  EXECUTION_OUTCOME_MESSAGE_PREFIX,
  MODEL_TRUNCATION_STEP,
  toProviderSafeExecutionOutcomeMessage
} from "./inference/model-messages";
import {
  HYDRATION_MESSAGE_OVERHEAD_BYTES,
  cachedMessageBytes,
  ThinkTranscriptCache,
  type HydrationResult
} from "./transcript-cache";
import {
  AgentContextProvider,
  Context,
  type ContextConfig
} from "agents/context";
/**
 * Think — an opinionated chat agent base class.
 *
 * Works as both a **top-level agent** (speaking the `cf_agent_chat_*`
 * WebSocket protocol to browser clients) and a **sub-agent** (called
 * via `chat()` over RPC from a parent agent).
 *
 * Each instance holds one conversation in its own SQLite storage, backed by
 * Sessions — providing tree-structured messages, context blocks, compaction,
 * and FTS5 search.
 *
 * Configuration overrides:
 *   - getModel()            — return a model id string (resolved via the
 *                             built-in workers-ai-provider) or a LanguageModel
 *   - getSystemPrompt()     — instructions at the top of the system prompt
 *   - getTools()            — return the ToolSet for the agentic loop
 *   - maxSteps              — max tool-call rounds per turn (default: 10)
 *   - configureSession()    — compaction and search policy
 *   - configureContext()    — declare prompt context blocks
 *
 * Lifecycle hooks:
 *   - beforeTurn()          — inspect/override context, tools, model before inference
 *   - beforeStep()          — per-step callback to override model, messages, tool selection
 *   - beforeToolCall()      — intercept tool calls (block, modify args, substitute result)
 *   - afterToolCall()       — inspect tool results after execution
 *   - onStepFinish()        — per-step callback (logging, analytics)
 *   - onChunk()             — per-chunk callback (streaming analytics)
 *   - onChatResponse()      — post-turn lifecycle hook (logging, chaining, analytics)
 *   - onChatError()         — customize error handling
 *
 * Production features:
 *   - WebSocket chat protocol (compatible with useAgentChat / useChat)
 *   - Sub-agent RPC streaming via StreamCallback
 *   - Session-backed storage with tree-structured messages
 *   - Context blocks with LLM-writable persistent memory
 *   - Non-destructive compaction (summaries replace ranges at read time)
 *   - FTS5 full-text search across conversation history
 *   - Abort/cancel support (one abort signal per request)
 *   - Error handling with partial message persistence
 *   - Message sanitization (strips OpenAI ephemeral metadata)
 *   - Row size enforcement (compacts large tool outputs)
 *   - Resumable streams (replay on reconnect)
 *
 * @experimental The API surface may change before stabilizing.
 *
 * @example
 * ```typescript
 * import { Think } from "@cloudflare/think";
 *
 * export class MyAgent extends Think<Env> {
 *   getModel() {
 *     // A string is resolved via the built-in workers-ai-provider off env.AI.
 *     // Use a "@cf/..." id for Workers AI, or a "provider/model" slug like
 *     // "openai/gpt-5.5" to route through AI Gateway.
 *     return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
 *   }
 *
 *   getSystemPrompt() {
 *     return "You are a helpful coding assistant.";
 *   }
 * }
 * ```
 *
 * @example With context blocks and self-updating memory
 * ```typescript
 * import { Think } from "@cloudflare/think";
 * import type { ContextConfig } from "agents/context";
 *
 * export class MemoryAgent extends Think<Env> {
 *   getModel() { ... }
 *
 *   configureContext(): ContextConfig[] {
 *     return [
 *       {
 *         label: "soul",
 *         provider: { get: async () => "You are a helpful coding assistant." }
 *       },
 *       {
 *         label: "memory",
 *         description: "Important facts learned during conversation.",
 *         maxTokens: 2000
 *       }
 *     ];
 *   }
 * }
 * ```
 */

import * as skills from "./skills";

// Re-export AI SDK types that appear on Think's public lifecycle hooks
// so users can import them from a single place.
export type {
  PrepareStepFunction,
  PrepareStepResult,
  StepResult,
  StopCondition,
  TextStreamPart,
  TypedToolCall,
  TypedToolResult
} from "ai";
export { skills };
export type {
  Skill,
  SkillCatalog,
  SkillRunContext,
  SkillSource
} from "agents/skills";

export type {
  CancelSubmissionResult,
  DeleteSubmissionsOptions,
  ListSubmissionsOptions,
  SubmitMessagesResult,
  ThinkSubmissionInspection,
  ThinkSubmissionStatus,
  WaitForSubmissionOptions
} from "./submissions";

export { messengerChannel } from "./channels";
export type {
  ChannelCapabilities,
  ChannelContext,
  ChannelDefinition,
  ChannelDeliveryPolicy,
  ChannelDeliverySurface,
  ChannelIngress,
  ChannelKind,
  NormalizedChannelDefinition,
  ThinkChannels
} from "./channels";
export type { DeliveryKind } from "./messengers";
export { ThinkSession, ThinkSession as Session } from "./session";
export type {
  CompactAfterOptions,
  CompactionErrorHandler,
  SessionContextOptions
} from "./session";
export type { SessionMessage } from "agents/sessions";
export type { FiberContext, FiberRecoveryContext } from "agents";
export type {
  ThinkIntervalSchedule,
  ThinkScheduledTask,
  ThinkScheduledTaskContext,
  ThinkScheduledTasks,
  ThinkScheduledTaskSchedule,
  ThinkTime,
  ThinkWallClockSchedule
} from "./scheduled-tasks";
export type {
  ThinkWorkspace,
  ThinkWorkspaceFilesystem
} from "./workspace-files";

export type {
  CreateFetchToolsOptions,
  FetchBindingTarget,
  FetchResult,
  FetchToolEvent,
  FetchErrorCode,
  FetchResponseMode,
  FetchRedirectPolicy
} from "./tools/fetch";

// `ChatRecoveryIncident` / `ChatRecoveryKind` / `CHAT_RECOVERY_INCIDENT_KEY_PREFIX`
// are the canonical shared symbols from `agents/chat` (imported above); the
// persisted incident shape and key prefix are owned by the engine package so
// both consumers round-trip the same record across the deploy that ships them.

// The monotonic forward-progress marker the recovery budget keys off is
// derived from the stream log (`ReplyStreams.progressMarker`): durably
// flushed segments, folded into a retired total as their rows are deleted.
// Nothing is written per chunk. The pre-derivation KV counter
// (`CHAT_RECOVERY_PROGRESS_KEY`) is read once per isolate and seeded into the
// marker, so it is never read lower than an in-flight incident recorded.
// Recovery budget defaults (maxAttempts, maxRecoveryWork, stableTimeoutMs,
// terminalMessage, noProgressTimeoutMs, alarm debounce) now live in the shared
// incident engine (agents/chat) and are applied by `resolveChatRecoveryConfig`
// / `evaluateChatRecoveryIncident`. See design/rfc-chat-recovery-foundation.md.
// Auto-continuation barrier (#1649 / #1650): when the model emits parallel tool
// calls, the client answers each one independently and sends a `tool-result`
// with `autoContinue` per result. A fast tool's result must NOT trigger
// inference while a slower sibling is still `input-available` — doing so feeds
// the provider an incomplete tool-result set (MissingToolResultsError) or, with
// the transcript-repair backstop, silently flips the in-flight sibling to
// errored and runs a spurious extra continuation. So we hold the continuation
// until the step's batch settles (no `input-available`/`approval-requested`
// siblings).
//
// The barrier is event-driven (#1650): auto-continuation is only ever triggered
// by a tool-result/approval event, so instead of waiting on a fixed timer we
// drain the in-flight applies, re-check, and — if a sibling is still unanswered
// — simply return, leaving the pending continuation in place. The next sibling's
// result re-arms the coalesce timer (or, after eviction, re-creates the pending
// state from the persisted transcript) and re-runs the check; the continuation
// fires once the final sibling lands. This means a legitimately slow answer (a
// human-in-the-loop tool with no `execute`, an unbounded RPC) never fires
// through to a spurious error, and a true orphan (a sibling that never arrives)
// simply never auto-continues — the isolate is not pinned waiting for it.
// (Stable-state retry delay `CHAT_RECOVERY_STABLE_RETRY_DELAY_SECONDS` and the
// incident sweep — TTL selection, key prefix, and batched delete — now live in
// agents/chat; the reschedule is owned by the shared engine and the sweep by the
// shared `sweepStaleChatRecoveryIncidents` helper.)
// (The recovering-flag key/TTL and the stream-cleanup delay/re-arm loop now live
// in agents/chat — the durable recovery UX is driven via the shared
// `setChatRecovering` / `buildChatRecoveringFrame` helpers, and buffer cleanup via
// The N9 throttle lives
// there too as `AgentToolStreamProgressThrottle`.)

// (The terminal-record key and the recovering-flag key now live in agents/chat;
// the durable terminal/recovering records are driven via the shared
// `recordChatTerminal` / `clearChatTerminal` / `pendingChatTerminal` /
// `setChatRecovering` / `buildChatRecoveringFrame` helpers.)

export type { MediaEvictionConfig } from "./media-eviction";
export { action, isAction } from "./actions";
export type {
  Action,
  ActionApprovalDescriptor,
  ActionApprovalPolicy,
  ActionAuthorizationContext,
  ActionAuthorizationDecision,
  ActionConfig,
  ActionContext,
  ActionIdempotencyKey,
  ActionKind,
  ActionPermissionSpec,
  ReplyAttachment
} from "./actions";
export { defaultContextOverflowClassifier } from "./turn-types";
export type {
  ActiveTurn,
  AddMessagesOptions,
  ChatErrorClassification,
  ChatErrorContext,
  ChatInterruptedInfo,
  ChatOptions,
  ChatStartEvent,
  ChunkContext,
  ChunkPart,
  ContextOverflowConfig,
  DeliverNoticeOptions,
  ExtensionConfig,
  MessageMetadataCallback,
  OnStartDegradation,
  PrepareStepContext,
  RunTurnBase,
  RunTurnOptions,
  RunTurnStream,
  RunTurnSubmit,
  RunTurnWait,
  StepConfig,
  StepContext,
  StreamCallback,
  StreamableResult,
  ThinkModel,
  ThinkModelId,
  ToolCallContext,
  ToolCallDecision,
  ToolCallResultContext,
  TurnConfig,
  TurnContext,
  TurnInput,
  TurnInputMessages,
  TurnResult,
  TurnTrigger
} from "./turn-types";

/**
 * A single approval awaiting a human decision, unified across pause backends so
 * dashboards/voice/messenger can list and reconcile everything pending with one
 * call. `source: "action"` is a parked `kind: "durable-pause"` action;
 * `source: "codemode"` is a paused `execute`-tool execution. Both resolve via
 * {@link Think.approveExecution} / {@link Think.rejectExecution}.
 */
export interface PendingApproval {
  executionId: string;
  source: "action" | "codemode";
  descriptor: ActionApprovalDescriptor;
}

export interface RejectExecutionOptions {
  /**
   * Whether Think starts a model continuation after recording the rejection.
   * Defaults to `true`. Set this to `false` when the caller wants the
   * conversation to remain paused until a later user turn.
   */
  autoContinue?: boolean;
}

export type SubmitMessagesOptions = {
  submissionId?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  /** Channel id this submission belongs to. See the `channel` option of {@link RunTurnOptions}. */
  channel?: string;
};

// Lifecycle / result types are shared with `@cloudflare/ai-chat` via
// `agents/chat`. Re-exported from Think so subclasses can import them
// from `@cloudflare/think` directly.
export type {
  ChatResponseResult,
  ChatRecoveryConfig,
  ChatRecoveryContext,
  ChatRecoveryExhaustedContext,
  ChatRecoveryProgressContext,
  ChatRecoveryOptions,
  MessageConcurrency,
  ResolvedChatRecoveryConfig,
  SaveMessagesOptions,
  SaveMessagesResult,
  SkippedTurnReason
} from "agents/chat";

const { snapshot: snapshotDeclaredMembers, isOverridden: isMethodOverridden } =
  declaredOverrides(() => Think.prototype);

function toInput(
  input: Exclude<TurnInputMessages, (current: UIMessage[]) => unknown>
): UIMessage[] {
  if (typeof input === "string") {
    return [
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: input }]
      }
    ];
  }
  return Array.isArray(input) ? input : [input];
}

/**
 * Parts without the `step-start` the dropped waiting text leaves at their
 * end: the continuation opens its own step in the same message, so the
 * leftover would be an empty step before it.
 */
function withoutTrailingStepStart(
  parts: UIMessage["parts"]
): UIMessage["parts"] {
  let end = parts.length;
  while (end > 0 && parts[end - 1]?.type === "step-start") end--;
  // An attempt a reset cut off can leave a step that opened nothing, too:
  // one `step-start` stands for a run of them.
  const kept = parts
    .slice(0, end)
    .filter(
      (part, at, all) =>
        part.type !== "step-start" || all[at + 1]?.type !== "step-start"
    );
  return kept.length === parts.length ? parts : kept;
}

/** The field a written outcome's call keeps: the execution it resolves. */
const RESOLVED_EXECUTION_FIELD = "resolvedExecutionId";

/** Whether `message` holds the call an execution's outcome was written to. */
function resolvesExecution(message: UIMessage, executionId: string): boolean {
  return message.parts.some(
    (part) =>
      (part as Record<string, unknown>)[RESOLVED_EXECUTION_FIELD] ===
      executionId
  );
}

/** An approved action whose claim a reset left behind waits for it. */
const DEFER_DECISION = Symbol("think.deferDecision");

/** As in 0.24: what approving a call whose action was removed answers. */
function removedActionError(action: string): string {
  return (
    `Action "${action}" is no longer registered, so the ` +
    `approved call cannot run. The approval was consumed.`
  );
}

/** As in 0.24: tries of an approved durable pause before it gives up. */
const MAX_DECISION_TRIES = 3;

/**
 * An action's error envelope, capped as an action output is (an output
 * already was): the outcome is kept on its decision until written.
 */
function capErrorEnvelope(output: unknown): unknown {
  const error =
    output !== null && typeof output === "object"
      ? (output as { error?: unknown }).error
      : undefined;
  return error !== null &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
    ? prepareActionOutputForModel(output)
    : output;
}

/** The wire type of the recovering status frame (#1620). */
const CHAT_RECOVERING_FRAME = CHAT_MESSAGE_TYPES.CHAT_RECOVERING;

/** Marks an operation that answers the history with a new reply. */
const NEW_REPLY_KEY = "cf_think_new_reply";

type StaticTurnInput = Exclude<
  TurnInputMessages,
  (current: UIMessage[]) => unknown
>;

/** As 0.24's runTurn read static input: an empty string is no message. */
function runTurnMessages(input: StaticTurnInput): UIMessage[] {
  if (typeof input === "string" && input.length === 0) return [];
  return toInput(input);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Think's submission status for a harness operation status. */
function submissionStatus(
  status: ThinkOperationStatus & { readonly abortReason?: string }
): ThinkSubmissionInspection["status"] {
  switch (status.status) {
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "done":
      return "completed";
    case "unanswered":
      // A turn reset stops its submissions with this reason; as in 0.24,
      // they end skipped.
      if (status.abortReason === SKIPPED_BY_RESET) return "skipped";
      return status.reason === "aborted" || status.reason === "withdrawn"
        ? "aborted"
        : "error";
  }
}

/** The Tasks definition think@0.24.0 ran a chat turn under. */
const RELEASED_CHAT_TURN_DEFINITION = "__cf_internal_chat_turn";
/**
 * TEMPORARY (the import): a release's fiber turn that went on as its
 * submission's operation at start, by the turn's request id, until the
 * fiber's recovery has seen it.
 */
/**
 * The reason a submission's run is stopped with when the release's record
 * of it takes its place after a rollback: the stop is reported to nobody.
 * Not a text a caller's own `cancelSubmission()` reason can be mistaken
 * for.
 */
const ENDED_BY_RELEASE = "\u0000cf:ended-by-the-release";
/**
 * The status the release's row of a submission holds while THIS version is
 * running it. The release acts on `pending` (it runs it) and on `running`
 * (it ends it as interrupted when it finds no turn of its own for it): a
 * row under this word it leaves alone, so a rollback in the middle of the
 * run does not answer the submission a second time, and this version
 * takes its own run up again after the roll-forward. The row gets its real
 * end when the run ends here.
 */
const RELEASED_RUNNING_HERE = "carried";
const RELEASED_FIBER_SUBMISSION_PREFIX = "cf_think_released_fiber_turn:";
/**
 * What the release's turn of a submission had stashed for its recovery,
 * kept until this version's own copy of the submission is recovered.
 */
const RELEASED_SUBMISSION_STASH_PREFIX = "cf_think_released_stash:";
/** The note's value for a turn that was found finished: no operation. */
const RELEASED_FIBER_TURN_FINISHED = "\u0000finished";
/** Where a release kept a response hook its turn still owed. */
const RELEASED_OWED_RESPONSE_HOOK_PREFIX = "cf_think_pending_response_hook:";

/**
 * `added` without the tool calls `prompt` already holds (by call id): a
 * rewritten prompt may keep an approved call, and what is added for it is
 * then its result alone. One call and one result per id.
 */
function withoutRepeatedCalls(
  prompt: readonly ModelMessage[],
  added: ModelMessage[]
): ModelMessage[] {
  const held = new Set<string>();
  for (const message of prompt) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      continue;
    }
    for (const part of message.content) {
      if (part.type === "tool-call") held.add(part.toolCallId);
    }
  }
  if (held.size === 0) return added;
  return added.flatMap((message) => {
    if (message.role !== "assistant" || typeof message.content === "string") {
      return [message];
    }
    const content = message.content.filter(
      (part) =>
        !(
          (part.type === "tool-call" ||
            part.type === "tool-approval-request") &&
          held.has(part.toolCallId)
        )
    );
    return content.length === 0 ? [] : [{ ...message, content }];
  });
}

/** The operation a decision's continuation runs as, by its execution. */
const DECISION_CONTINUE_PREFIX = "decision-continue:";
/**
 * The queue item a decision's continuation starts through, and its
 * callback: the names think@0.24.0 queued its own under, so an item a
 * release left is run too.
 */
const DECISION_CONTINUATION_QUEUE_ID = "connectionless-continuation";
const DECISION_CONTINUATION_CALLBACK = "_cfRunConnectionlessContinuation";

/** What Think reports for a submission interrupted and not recovered. */
const SUBMISSION_INTERRUPTED =
  "Submission was interrupted after messages were applied.";
/**
 * An operation's reason as an app is told it: a turn that was cut and not
 * taken up again says so in Think's released sentence, not in the
 * harness's word for it.
 */
function saidOf(result: {
  readonly reason?: string;
  readonly gaveUpWith?: string;
}): string | undefined {
  // A turn recovery gave up says what its last model call failed with,
  // or the sentence its tab is shown.
  if (result.reason === "interrupted") {
    return result.gaveUpWith ?? SUBMISSION_INTERRUPTED;
  }
  return result.reason;
}
/** The same, when only some of its messages had been stored. */
const SUBMISSION_PARTLY_APPLIED =
  "Submission was interrupted after messages were partially applied.";

/**
 * Submissions read per page when deleting in bulk, whatever the limit: a
 * small limit does not cost a read per submission it passes over.
 */
const DELETE_PAGE = 100;

/** An operation's inspection: its status, times, key and metadata. */
type ThinkOperationInspection = NonNullable<
  Awaited<ReturnType<ThinkHarness["inspection"]>>
>;

/** A harness operation as 0.24's submission inspection. */
function submissionInspection(
  status: ThinkOperationInspection
): ThinkSubmissionInspection {
  // The metadata the app gave, without what Think keeps beside it.
  const { [SUBMISSION_PROGRESS_KEY]: _progress, ...app } =
    status.metadata ?? {};
  const metadata = Object.keys(app).length > 0 ? app : undefined;
  return {
    submissionId: status.operationId,
    requestId: status.operationId,
    status: submissionStatus(status),
    createdAt: status.createdAt,
    ...(status.startedAt !== undefined && { startedAt: status.startedAt }),
    ...(status.settledAt !== undefined && { completedAt: status.settledAt }),
    ...(status.idempotencyKey !== undefined && {
      idempotencyKey: status.idempotencyKey
    }),
    ...(metadata !== undefined && { metadata }),
    // A cancel's own reason, as in 0.24; else how the operation ended. A
    // turn that was interrupted and not recovered is reported in Think's
    // words. A stop with no reason is the status alone: `aborted` is not
    // an error, nor is any of the harness's own words for a turn that
    // never ran (stopped while it waited, say).
    ...(status.status === "unanswered" &&
      (status.abortReason ??
        (status.reason === undefined ||
        status.reason === "aborted" ||
        NEVER_RAN.has(status.reason)
          ? undefined
          : status.reason)) !== undefined && {
        error: status.abortReason ?? saidOf(status)
      }),
    ...("messageId" in status &&
      status.messageId !== undefined && { messageId: status.messageId })
  };
}

/** A status filter as a list, or none. */
function submissionStatuses(
  status: ThinkSubmissionStatus | ThinkSubmissionStatus[] | undefined
): ThinkSubmissionStatus[] | undefined {
  if (status === undefined) return undefined;
  return Array.isArray(status) ? status : [status];
}

/**
 * The run statuses a submission of these statuses can have. An operation
 * that ended unanswered is a completed run, so a terminal status other
 * than `completed` also looks at completed runs; callers match the mapped
 * status after.
 */
function taskStatusesFor(
  wanted: readonly ThinkSubmissionStatus[]
): TaskStatus[] {
  const out = new Set<TaskStatus>();
  for (const status of wanted) {
    if (status === "pending" || status === "running") {
      out.add("pending");
      out.add("running");
    } else {
      out.add("completed");
      if (status !== "completed") out.add(status);
      // A submission a turn reset ended is an aborted run.
      if (status === "skipped") out.add("aborted");
    }
  }
  return [...out];
}

/** What a `chat()` caller is told when a reset cuts its turn off (as 0.24). */
const CHAT_CLEARED_ERROR = "The chat was cleared before the turn finished.";

/** The KV key holding which earlier-release request context was carried. */
const RELEASED_REQUEST_CONTEXT_CARRIED_KEY = "cf_think:request_context_carried";

/**
 * A short mark of the request context an earlier release kept: the two
 * values' lengths and two independent hashes of their text.
 */
function releasedContextMark(
  lastClientTools: string | undefined,
  lastBody: string | undefined
): string {
  let djb = 5381;
  let fnv = 0x811c9dc5;
  const texts = [lastClientTools ?? "", lastBody ?? ""];
  for (const text of texts) {
    for (let at = 0; at < text.length; at++) {
      const code = text.charCodeAt(at);
      djb = ((djb * 33) ^ code) | 0;
      fnv = Math.imul(fnv ^ code, 0x01000193);
    }
    // The end of one value: the same text split otherwise marks otherwise.
    djb = ((djb * 33) ^ 0x1f) | 0;
    fnv = Math.imul(fnv ^ 0x1f, 0x01000193);
  }
  return `${lastClientTools === undefined ? "-" : texts[0].length}:${
    lastBody === undefined ? "-" : texts[1].length
  }:${djb}:${fnv}`;
}

/** What Think says when a turn is asked for with no message to send. */
const NO_MESSAGES_TO_SEND =
  "No messages to send to the model. This usually means the chat request " +
  "arrived before any messages were persisted.";

/** The reasons ThinkHarness ends an operation with when it never ran. */
const NEVER_RAN = new Set([
  "withdrawn",
  "not_waiting",
  "not_found",
  "empty",
  "awaiting_client"
]);

/** A programmatic turn stopped, or cleared by a reset, before it began. */
function cutOffBeforeStart(cut: "stopped" | "cleared"): SaveMessagesResult {
  return cut === "cleared"
    ? { requestId: crypto.randomUUID(), status: "skipped", reason: "cleared" }
    : { requestId: crypto.randomUUID(), status: "aborted", reason: "stopped" };
}

function saveResult(result: ThinkOperationResult): SaveMessagesResult {
  if (result.status === "done") {
    return { requestId: result.operationId, status: "completed" };
  }
  // A stopped turn ends "aborted"; one stopped while it waited, before it
  // started, ends "withdrawn". Think reports both as aborted by a stop.
  if (result.reason === "aborted" || result.reason === "withdrawn") {
    return {
      requestId: result.operationId,
      status: "aborted",
      reason: "stopped"
    };
  }
  return {
    requestId: result.operationId,
    status: "error",
    ...(result.reason !== undefined && { error: saidOf(result) })
  };
}

/** The request a tab's stop frame names, if `message` is one. */
function cancelledRequestOf(message: WSMessage): string | undefined {
  if (typeof message !== "string" || !message.includes("_cancel")) {
    return undefined;
  }
  try {
    const frame = JSON.parse(message) as { type?: unknown; id?: unknown };
    return frame.type === "cf_agent_chat_request_cancel" &&
      typeof frame.id === "string"
      ? frame.id
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a tab's frame is a chat clear. */
function isChatClear(message: WSMessage): boolean {
  if (typeof message !== "string" || !message.includes("chat_clear")) {
    return false;
  }
  try {
    return (
      (JSON.parse(message) as { type?: unknown }).type === "cf_agent_chat_clear"
    );
  } catch {
    return false;
  }
}

export class Think<
  Env extends Cloudflare.Env = Cloudflare.Env,
  State = unknown,
  Props extends object = object
> extends Agent<Env, State, Props> {
  static readonly CHAT_FIBER_NAME = "__cf_internal_chat_turn";
  /**
   * How long after its turn started an interrupted submission is still
   * recovered. Past it, the submission ends `error`.
   */
  protected static submissionRecoveryStaleMs = 15 * 60 * 1000;

  /** Model calls per turn. Read per call, so a subclass field applies. */
  maxSteps = 10;
  /** Whether reasoning reaches the stream, as in 0.24; a turn may say. */
  sendReasoning = true;

  /** How a messenger thread's burst of messages is answered, as in 0.24. */
  messengerConcurrency: MessengerConcurrency = DEFAULT_MESSENGER_CONCURRENCY;

  /**
   * Metadata for every assistant message, as in 0.24. A turn's
   * `beforeTurn` may return its own `messageMetadata` instead.
   */
  messageMetadata?: MessageMetadataCallback;

  /**
   * Opt-in handling for a turn that overflows the context window, as on
   * Think. Unset leaves an overflow terminal.
   */
  contextOverflow?: ContextOverflowConfig;

  /** Store model input/output on `chat` spans. */
  storeMessages = false;

  /** Store tool input/output on `execute_tool` spans. */
  storeTools = false;

  /** @internal */
  readonly harness: ThinkHarness;
  readonly #chat: ThinkChat;
  /**
   * The messengers from `getMessengers()` and `configureChannels()`, as
   * Chat SDK Channels, once start has read them; `undefined` on a
   * sub-agent and for an app with none.
   */
  #messengers: ThinkMessengerChannels | undefined;
  /** Where the messengers mount: installed empty on the root, filled at start. */
  #messengerSlot: ThinkMessengerChannels | undefined;

  /**
   * Install the empty slot the messengers mount in: on the root, before
   * startup locks the capabilities. It calls nothing of the app's and
   * touches no storage; `onStart` fills it once it has read the messengers.
   */
  #reserveMessengerSlot(): void {
    // As in 0.24: a sub-agent has no messengers. Its root's post for it.
    if (this.#messengerSlot || this.parentPath.length > 0) return;
    this.#messengerSlot = messengerChannels({
      harness: this.harness,
      tasks: this.tasks,
      root: () => this.parentPath.length === 0,
      kv: this.ctx.storage.kv,
      storage: this.ctx.storage,
      parent: this,
      concurrency: () => this.messengerConcurrency,
      // A thread's conversation: a sub-agent of this class unless the
      // resolver names another, as in 0.24.
      subAgent: async (agentClass, name) =>
        (await this.subAgent(
          (agentClass ?? this.constructor) as SubAgentClass<Think>,
          name
        )) as unknown as Required<MessengerThinkTarget>
    });
    this.lifecycle
      .use(this.#messengerSlot.channels.streams)
      .use(this.#messengerSlot.channels);
  }
  /** TEMPORARY (the import): the recovered replies think@0.24.0 kept. */
  readonly #releasedReplies: ReleasedReplies;
  readonly #handlers: Parameters<
    ConstructorParameters<typeof ThinkChat>[0]["webSockets"]["use"]
  >[0][] = [];

  /** The conversation, configured by {@link configureSession}. */
  session!: ThinkSession;

  /**
   * The agent's Workspace, as in 0.24: a subclass may assign its own; by
   * default one on this Durable Object's storage, made at start.
   */
  workspace!: ThinkWorkspace;

  /** Offer the connected MCP servers' tools each turn, as in 0.24. */
  includeMcpTools = true;

  /** Wait for MCP connections before a turn's tools are built, as in 0.24. */
  waitForMcpConnections: boolean | { timeout: number } = false;

  /** WorkerLoader binding for sandboxed extensions, as in 0.24. */
  extensionLoader?: WorkerLoader;

  /** The sandboxed extensions, made at start when `extensionLoader` is set. */
  extensionManager?: ExtensionManager;

  /** Per-extension hook timeout in milliseconds, as in 0.24. */
  hookTimeout = 5000;

  /** Runs the sandboxed extensions' hooks of each turn, as 0.24 did. */
  readonly #extensionHooks = new ThinkExtensionHooks(
    () =>
      this.extensionManager &&
      this.extensionManager.coreFor(() => this.hookTimeout)
  );

  /** Think's opt-in fetch tools, as in 0.24: off unless set. */
  fetchTools: false | Omit<CreateFetchToolsOptions, "workspace" | "onEvent"> =
    false;

  /**
   * As in 0.24: the byte budget for the in-memory message view. A stored
   * transcript larger than this is hydrated as its most recent messages
   * that fit, and `chat:hydration:windowed` is emitted. Non-finite or
   * non-positive: always the whole transcript.
   *
   * @default 32 * 1024 * 1024
   */
  hydrationByteBudget: number = 32 * 1024 * 1024;

  /** The in-memory message view, bounded by `hydrationByteBudget`. */
  readonly #transcript = new ThinkTranscriptCache({
    budget: () => this.hydrationByteBudget,
    // As in 0.24, through the session `configureSession` returned, so an
    // app's wrapping of its reads applies; before it exists, the harness's.
    readAll: async () =>
      this.session
        ? ((await this.session.getHistory()) as UIMessage[])
        : this.harness.session().messages(),
    readRecent: async (budget) => {
      const recent = this.session
        ? await this.session.getRecentHistory(budget)
        : await (await this.#rootHandle()).getRecentHistory(budget);
      return { ...recent, messages: recent.messages as UIMessage[] };
    },
    emitWindowed: (payload) => this._emit("chat:hydration:windowed", payload),
    // A refresh is where an eviction pass may become worth scheduling, as
    // in 0.24.
    refreshed: () => this.#mediaEviction.request()
  });

  /**
   * Evict aged media from the conversation, as in 0.24: the bytes go to
   * the Workspace and a marker stays in the message.
   */
  mediaEviction: MediaEvictionConfig | boolean = true;

  /** How many messages the media-eviction cutoff moves by at a time. */
  truncationStep = MODEL_TRUNCATION_STEP;

  /** Aged-media eviction passes: Think's capability, on this shell's view. */
  readonly #mediaEviction = new MediaEvictionPasses({
    config: () => resolveMediaEvictionConfig(this.mediaEviction),
    truncationStep: () => this.truncationStep,
    cachedMessages: () => this.#transcript.messages,
    agedRowsHiddenFromCache: () =>
      this.#transcript.lastHydration?.truncated === true ||
      this.#transcript.messages.some((message) =>
        isCompactionMessage(message as unknown as SessionMessage)
      ),
    storedBytes: () =>
      this.#transcript.lastHydration?.totalContentBytes ?? null,
    storedPathRows: (options) => this.session.internal_storedPathRows(options),
    readMessage: async (id) =>
      (await this.session.getMessage(id)) as unknown as UIMessage | null,
    openFiles: () => new WorkspaceFiles(this.workspace),
    // An update, never an insert, as in 0.24: a row a clear removed
    // during the pass stays removed.
    updateMessage: (message) =>
      this.session.updateMessage(message as unknown as SessionMessage),
    emitEvicted: (totals) =>
      (
        this._emit as unknown as (
          type: string,
          payload: Record<string, unknown>
        ) => void
      ).call(this, "chat:media:evicted", {
        ...totals,
        externalizedBytes: totals.bytes
      }),
    // A facet has no alarm of its own: its pass goes through the root's
    // queue, named by its path, as in 0.24.
    queueRouted: () =>
      this.queue("_cfEvictAgedMedia", undefined, {
        id: `media-eviction:${JSON.stringify(this.selfPath)}`
      })
  });
  #context: Context | undefined;
  /** Ends the view's subscription to the root session's change feed. */
  #unsubscribeMirror: (() => void) | undefined;
  #handle: Session | undefined;
  /** Each submission's status reports, run one at a time in order. */
  readonly #submissionStatuses = new SubmissionStatusQueue();
  /** Skills from `getSkills()`, loaded in onStart as 0.24 loaded them. */
  readonly #skills = new ThinkSkills();
  /** Think's `think_config` rows, the table and migration Think has. */
  readonly #config = new ThinkConfigStore();
  #configCache: unknown = null;
  /** What `beforeTurn` returned for the running operation's turn. */
  #ownTurn:
    | {
        readonly operationId: string;
        readonly own: TurnConfig | void;
        /** When the turn's first model call was prepared (ms). */
        readonly startedAt: number;
        /** The default model, once a call of the turn resolved it. */
        defaultModel?: LanguageModel;
        /** The messages `beforeTurn` rewrote the turn's prompt to, if any. */
        messages?: TurnConfig["messages"];
        /** How many parts of a continued reply the rewrite already had. */
        replyParts?: number;
        /** The calls of that reply that were still open at the rewrite. */
        openCalls?: Set<string>;
        /** Whether the turn continues a reply (its first call's value). */
        continuation?: boolean;
        /** The message the turn's history ends at. */
        readonly leafId?: string;
        /** The proactive compactions the turn tried (`contextOverflow`). */
        proactive?: number;
        /** The history a proactive compaction left, for the turn's later calls. */
        compactedHead?: UIMessage[];
        /** The turn's `stopWhen`, checked as each step ends. */
        stopWhen?: TurnConfig["stopWhen"];
        /** The writer of the reply's finish metadata, and its last part. */
        finishWrite?: (part: unknown) => Record<string, unknown> | undefined;
        lastFinish?: unknown;
        /** Each step's usage and finish reason, for `stopWhen`. */
        stepMeta?: Array<{ usage?: LanguageModelUsage; finishReason?: string }>;
        /** The step whose server tools `stopWhen` waits on. */
        pendingStop?: {
          readonly step: number;
          readonly message: UIMessage;
          readonly segment: number;
          readonly waiting: Set<string>;
          readonly results: unknown[];
        };
      }
    | undefined;
  /**
   * What started each operation (Think's `TurnTrigger`) and its turn's
   * abort signal, by operation id, until it settles.
   */
  readonly #turns = new Map<string, { readonly trigger: TurnTrigger }>();
  /**
   * A signal for a resumed approval's grant, by operation, until the
   * operation settles: it fires if the operation ends unanswered.
   */
  readonly #grantSignals = new Map<string, AbortController>();

  async #grantSignal(operationId: string): Promise<AbortSignal> {
    const kept = this.#grantSignals.get(operationId);
    if (kept) return kept.signal;
    // An operation that already ended (stopped while the grant was being
    // prepared) gets a signal that says so, and nothing is kept for it.
    const status = await this.harness.session().inspect(operationId);
    if (status && status.status !== "queued" && status.status !== "running") {
      return stoppedStatus(status)
        ? AbortSignal.abort()
        : new AbortController().signal;
    }
    // A grant prepared beside this one while it waited keeps its signal:
    // one signal per operation, so a stop reaches both.
    const raced = this.#grantSignals.get(operationId);
    if (raced) return raced.signal;
    const controller = new AbortController();
    this.#grantSignals.set(operationId, controller);
    return controller.signal;
  }
  /**
   * A step that called tools, by operation, until its tools ran: at most
   * one per running operation, removed when it ends.
   */
  readonly #openSteps = new Map<string, OpenStep>();
  /**
   * The input the model gave each running tool call, by call id, from
   * `beforeToolCall` to `afterToolCall`, which removes it; what an
   * operation leaves goes when it settles.
   */
  readonly #modelInputs = new Map<
    string,
    {
      readonly operationId: string;
      readonly input: unknown;
      /** When the call was decided, for its duration. */
      started: number;
    }
  >();
  /** Builds string models through one cached default provider, as 0.24. */
  readonly #models = new ThinkModelResolver({
    binding: () => this.getAIBinding(),
    gateway: (model) => this.getGateway(model),
    sessionAffinity: () => this.sessionAffinity
  });
  /**
   * Render a reply attachment for delivery to the turn's channel, as on
   * Think: the text or markdown to post, or `undefined` to skip it (unknown
   * types, and types a channel handles itself, such as `voice_note`).
   */
  renderAttachment(
    attachment: ReplyAttachment
  ): string | { markdown: string } | undefined {
    return defaultAttachmentText(attachment);
  }

  /** The latest turn's reply attachments, as in 0.24. */
  readonly #replyAttachments = new ReplyAttachments();
  /** The action ledger's coalescing, as in 0.24. */
  readonly #effects = createEffectState(releasedActionRows(this.ctx.storage));
  /** Each approval-gated action's summary, permissions and risk. */
  readonly #actionMetadata = new Map<string, CompiledActionMetadata>();
  /**
   * The descriptors of calls asked for approval since this isolate started.
   * After a restart a pending call's descriptor is computed again from its
   * action and input.
   */
  readonly #actionDescriptors = new Map<string, ActionApprovalDescriptor>();

  constructor(ctx: AgentContext, env: Env) {
    snapshotDeclaredMembers(new.target.prototype);
    super(ctx, env);
    registerDeliverySink(
      this.tasks,
      WORKFLOW_NOTIFICATION_SINK,
      workflowNotificationSink(
        (notification) =>
          this.sendWorkflowEvent(
            notification.workflowName as string & {},
            notification.workflowId,
            notification.event
          ),
        (error) => this.onError(error)
      )
    );
    registerEffectTask(this.tasks, this.#effects);
    // Decisions a released Think parked for durable-pause actions
    // (`actpause_…`) are carried forward: listed, and decided here (H11).
    registerDecisionTask(this.tasks, (runId) => this.#decisionReport(runId));
    const self = this;
    this.harness = new ThinkHarness({
      // The Agent's own Tasks, which Think's runs already use.
      tasks: this.tasks,
      // In Think's tool order: the workspace's tools, then fetch.
      extensions: [
        // Think waits for MCP connections at the top of a turn, before any
        // tool is built.
        {
          name: "mcp-connections",
          extension: mcpConnectionsExtension(
            () => this.mcp,
            () => this.waitForMcpConnections
          )
        },
        {
          name: "workspace",
          // Made here when first needed, as at start: Channels follows a
          // run cut off by a reset as it starts, before Think's onStart.
          extension: workspaceExtension(
            () =>
              (this.workspace ??= new Workspace({ storage: this.ctx.storage }))
          )
        },
        {
          name: "fetch",
          extension: fetchExtension(
            () => this.fetchTools,
            () => this.workspace,
            (event) =>
              (
                this._emit as unknown as (
                  type: string,
                  payload: Record<string, unknown>
                ) => void
              ).call(this, "tool:fetch", { ...event })
          )
        },
        // The actions follow the agent's own tools, as in 0.24.
        {
          name: "actions",
          after: true,
          extension: actionsExtension(
            () => this.getActions(),
            this.#actionToolHost,
            this.#actionMetadata
          )
        },
        // The sandboxed extensions' tools follow the actions, as in
        // Think. Then skills, then MCP tools.
        {
          name: "sandboxed",
          after: true,
          extension: sandboxedExtensions(() => this.extensionManager)
        },
        {
          name: "skills",
          after: true,
          extension: skillsExtension(this.#skills, () =>
            this.getSkillScriptRunner()
          )
        },
        {
          name: "mcp",
          after: true,
          extension: mcpExtension({
            manager: () => this.mcp,
            include: () => this.includeMcpTools
          })
        },
        // A workflow turn's final-answer tool, last: its name is chosen
        // against every tool the turn offers, as in 0.24.
        {
          name: "final-answer",
          after: true,
          extension: (ctx) =>
            ctx.tools.transform((tools) => this.#addFinalAnswer(tools))
        }
      ],
      // Think's reserved keys, so client writes are stripped the same way.
      reservedMetadataKeys: ["channel", "turnMetadata"],
      // Think's own API writes and configures the Sessions handle directly.
      configureSession: (handle, id) => {
        if (id === this.harness.session().id) this.#handle = handle;
      },
      // The root session's blocks, built in onStart, as 0.24 built them.
      context: (_handle, id) =>
        id === this.harness.session().id ? this.#context : undefined,
      model: async () => this.resolveModel(await this.getModel()),
      // As in 0.24: an overridden getSystemPrompt() stays above the
      // context blocks; the default is only the fallback when the context
      // has no text, the skill catalog's and a prompt a release froze
      // included.
      system: async () => {
        if (isMethodOverridden(this, "getSystemPrompt")) {
          return this.getSystemPrompt();
        }
        if (this.#skills.loaded) return undefined;
        if (this.#context && this.#context.getBlocks().length > 0) {
          return undefined;
        }
        // From the window Think holds, not the whole path: a chat can be
        // too long to read root-first.
        const frozen =
          (await this.#context?.freezeSystemPrompt({
            messages: this.messages as SessionMessage[]
          })) ?? "";
        return frozen ? undefined : this.getSystemPrompt();
      },
      // As in 0.24: a tool a tab's turn runs sees that tab's connection.
      tools: async () => this.#withTurnConnection(await this.getTools()),
      // The harness cuts older messages as 0.24 did, by its step.
      truncationStep: () => this.truncationStep,
      // As in 0.24: an execution-outcome note is stored as a system
      // message and sent to the model as user context.
      providerMessage: toProviderSafeExecutionOutcomeMessage,
      // The replies a tab's request sent, for the reconciling of its list.
      // As in 0.24: traced out of the box, named by the class, the
      // instance and the Durable Object; payloads only when opted in.
      tracing: (call) => ({
        agentName: this.constructor.name,
        agentId: this.name,
        conversationId: this.ctx.id.toString(),
        ...(call !== undefined && {
          turn: turnTraceOf({
            requestId: call.operationId,
            // What admitted the turn, as its hooks are told.
            trigger:
              this.#turns.get(call.operationId)?.trigger ??
              (this.#webRequests.has(call.operationId)
                ? "ws-chat"
                : "programmatic"),
            ...(this.#turnChannel?.operationId === call.operationId &&
              this.#turnChannel.channelId !== undefined && {
                channel: this.#turnChannel.channelId
              }),
            continuation: call.continuation,
            generation: this.#clears
          })
        }),
        storeMessages: this.storeMessages,
        storeTools: this.storeTools
      }),
      repliesSentWith: (operationId) => this.#repliesSent.get(operationId),
      hydrationByteBudget: () => this.hydrationByteBudget,
      // Read when a cut turn is recovered, after a rollback.
      releaseRanSince: () => this._releaseRanSince,
      // As in 0.24: a browser's new user message is stored with its
      // channel, which only the server sets.
      questionMetadata: (operationId) =>
        this.#webRequests.has(operationId) ? { channel: "web" } : undefined,
      approvalDescriptor: (toolCallId) =>
        this.#actionDescriptors.get(toolCallId),
      // An app's `repairInterruptedToolPart` decides, as in 0.24; its
      // `super` call answers what the harness would.
      repairInterruptedToolPart: (part, repaired, clientToolNames) => {
        this.#harnessRepair = { repaired, clientToolNames };
        try {
          return this.repairInterruptedToolPart(part);
        } finally {
          this.#harnessRepair = undefined;
        }
      },
      // A turn's `beforeTurn` may set its own, as in 0.24.
      get maxSteps() {
        return self.#turnMaxSteps ?? self.maxSteps;
      },
      // One submission's reports in order, as in 0.24.
      onSubmissionStatus: (status) =>
        this.#submissionStatuses.run(status.operationId, () =>
          this.#submissionStatus(status)
        ),
      // Think's `chatRecovery`, read when a run starts, as in 0.24.
      get recovery() {
        return self.#recoveryOptions();
      },
      hooks: {
        // As in 0.24: a workflow turn's final-answer tool is plumbing,
        // never stored. A reply that held only it is not stored at all.
        // As in 0.24: a structured workflow turn that ends without its
        // final-answer tool's answer fails.
        finishMetadata: ({ operationId }) => {
          const own = this.#ownTurn;
          if (own?.operationId !== operationId) return undefined;
          const part = own.lastFinish;
          own.lastFinish = undefined;
          return part === undefined ? undefined : own.finishWrite?.(part);
        },
        beforeTurnEnd: ({ operationId }) => {
          const final = this.#finalAnswer;
          if (final?.operationId === operationId && !final.output) {
            throw new Error(
              `Model ended the turn without calling the ${final.name} tool`
            );
          }
          // As in 0.24: an answer too large for the workflow's event
          // fails the submission, with the reason.
          if (
            final?.operationId === operationId &&
            final.output &&
            !submissionOutputFits(final.output.value)
          ) {
            throw new Error(submissionOutputTooLarge(final.output.value).error);
          }
          // Kept with the submission before the turn ends, as 0.24 kept
          // it with the outcome: a reset before the workflow is told must
          // not lose the answer.
          if (final?.operationId === operationId && final.output) {
            this.tasks.patchMetadata(operationId, SUBMISSION_PROGRESS_KEY, {
              output: final.output.value as TaskJson
            });
          }
        },
        storedReply: (stored) => {
          const message = this.#withPausedDescriptors(stored);
          const kept = withoutFinalAnswerParts(message);
          return kept === message ||
            kept.parts.some((part) => part.type !== "step-start")
            ? kept
            : { ...kept, parts: [] };
        },
        onRecovery: (context) => this.#onRecovery(context),
        onContextOverflow: ({ operationId, signal }) =>
          this.#onContextOverflow(operationId, signal),
        beforeTurn: (turn) => this.#beforeTurn(turn),
        beforeToolCall: async (call) => {
          // As in 0.24, the final-answer tool is plumbing: no hook sees it.
          if (this.#isFinalAnswer(call)) return undefined;
          // The step's chunks reach extensions before its tool calls do.
          await this.#chunkHooks;
          // A call approved after a restart runs before any model call of
          // its turn: the turn's grant is asked for here.
          await this.#authorizeTurn(call.operationId, async () => {
            // Asked for here, and only resolved when the grant reads it:
            // a failing `getModel()` fails that read, as in 0.24.
            let chosen: ThinkModel | undefined;
            let failure: unknown;
            try {
              chosen = await this.getModel();
            } catch (error) {
              failure = error;
            }
            let model: LanguageModel | undefined;
            const self = this;
            return {
              system: this.getSystemPrompt(),
              messages: await convertToModelMessages(this.messages, {
                ignoreIncompleteToolCalls: true
              }),
              tools: {},
              // Resolved only when read, as in 0.24.
              get model() {
                if (failure !== undefined) throw failure;
                return (model ??= self.resolveModel(chosen as ThinkModel));
              },
              continuation: true,
              requestId: call.operationId,
              // As 0.24's resuming turn: what started it (after a restart,
              // an approval's continuation), and a signal that fires if the
              // operation is stopped.
              trigger:
                this.#turns.get(call.operationId)?.trigger ??
                "auto-continuation",
              abortSignal: await this.#grantSignal(call.operationId)
            } as unknown as TurnContext;
          });
          const decision = await this.#beforeToolCall(call);
          // As in 0.24: an approved action runs with the input a human
          // approved, or not at all.
          if (
            decision?.action === "run" &&
            decision.input !== undefined &&
            this.#actionMetadata.has(call.toolName)
          ) {
            const approved = await this.#approvedInput(call.toolCallId);
            if (
              approved.found &&
              stableStringify(decision.input) !==
                stableStringify(approved.input)
            ) {
              return {
                action: "substitute",
                output: actionApprovalInputErrorEnvelope()
              };
            }
          }
          // As in 0.24: extensions hear of a call that runs, with the
          // input it runs with.
          if (!decision || decision.action === "run") {
            const input =
              decision?.action === "run" && decision.input !== undefined
                ? decision.input
                : call.input;
            await this.#extensionHooks.toolCallStart({
              // SAFETY: a snapshot reads the name, id and input only.
              toolCall: { ...call, input } as unknown as TypedToolCall<ToolSet>,
              stepNumber: undefined
            });
            // The call's time starts as it runs, after the extensions heard.
            const kept = this.#modelInputs.get(call.toolCallId);
            if (kept) {
              this.#modelInputs.set(call.toolCallId, {
                ...kept,
                started: Date.now()
              });
            }
          }
          return decision;
        },
        afterToolCall: async (result) => {
          if (this.#isFinalAnswer(result)) return;
          await this.#toolSettledForStop(result.operationId, {
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            input: result.input,
            ok: result.ok,
            ...(result.ok && { output: result.output })
          });
          const kept = this.#modelInputs.get(result.toolCallId);
          // From the decision to run it to its result, as 0.24 timed
          // `execute`: not the approval before it or the hooks after.
          const toolExecutionMs = kept ? Date.now() - kept.started : 0;
          await this.#extensionHooks.toolCallFinish({
            // SAFETY: a snapshot reads the name, id and input only.
            toolCall: result as unknown as TypedToolCall<ToolSet>,
            stepNumber: undefined,
            durationMs: toolExecutionMs,
            success: result.ok,
            ...(result.ok
              ? { output: result.output }
              : { error: result.errorText })
          });
          const modelInput = kept ? kept.input : result.input;
          this.#modelInputs.delete(result.toolCallId);
          // What `execute` threw, in the isolate that ran it; a failure
          // read back after a restart has its text only.
          const error = result.ok
            ? undefined
            : "error" in result
              ? result.error
              : result.errorText;
          return this.afterToolCall({
            type: "tool-call",
            toolName: result.toolName,
            toolCallId: result.toolCallId,
            input: modelInput,
            stepNumber: result.step,
            messages: result.messages ?? [],
            requestId: result.operationId,
            toolExecutionMs,
            durationMs: toolExecutionMs,
            ...(result.ok
              ? {
                  toolOutput: { type: "tool-result", output: result.output },
                  success: true,
                  output: result.output
                }
              : {
                  toolOutput: { type: "tool-error", error },
                  success: false,
                  error
                })
          } as unknown as ToolCallResultContext);
        },
        onStepFinish: async ({
          message,
          finishReason,
          operationId,
          step,
          usage,
          record
        }) => {
          await this.#chunkHooks;
          // The step before this one ran its tools since: its results are
          // in this message now.
          await this.#endStep(operationId, message);
          const segment = stepSegments(message);
          const ended = {
            operationId,
            step,
            finishReason,
            segment,
            usage,
            record
          };
          await this.#stepEndedForStop(operationId, step, message, segment, {
            ...(usage && { usage }),
            ...(finishReason !== undefined && { finishReason })
          });

          // A step that called tools ends once they ran, as an AI SDK step
          // does: at the next step, or at the turn's end.
          if (stepResultOf(message, segment).toolCalls.length > 0) {
            this.#openSteps.set(operationId, ended);
            return;
          }
          await this.#stepEnded(ended, message);
        },
        onChunk: ({ chunk, operationId }) => {
          // The reply's `start` goes out when the model call starts, ahead
          // of anything the model streams: a call that fails after it has
          // still streamed nothing (its failure's stage is the turn's).
          if (chunk.type !== "start") this.#streamed.add(operationId);
          // It sends: a tab that connects now is offered the stream, not
          // told it is recovering.
          this.#recoveryAttempts.add(operationId);
          this.#noteLiveCall(operationId, chunk);
          // The AI SDK's stream part, which Think gives its extensions and
          // `onChunk` alike.
          const part = streamPartOf(chunk, this.#callsOf(operationId), (id) =>
            this.#storedCall(id)
          );
          this.#dispatchChunk(part);
        },
        onTurnEnd: async (end) => {
          // The decisions that waited for this turn's reply to be stored,
          // as their runs record it (durable): written one after another.
          this.#reportAwaitingDecisions(end.operationId);
          // Its recovering status ends with it, however it ended.
          await this.#endRecovering(end.operationId);
          // Its messenger context, for its response hook, taken first so it
          // is forgotten whichever way the hook ends. A turn that did not
          // run here (a terminal report replayed after a reset) reads it
          // from its user message as stored.
          const ranHere = this.#ranHere.delete(end.operationId);
          const kept = this.#responseContexts.get(end.operationId);
          this.#responseContexts.delete(end.operationId);
          const responding =
            kept ??
            (!ranHere && this.#messengers
              ? await this.#storedMessengerContext(
                  end.message?.id ?? end.messageId
                )
              : undefined);
          // A turn no `chat()` caller waits on: an overflow it could not
          // recover reaches `onChatError` here, classified, as 0.24 reported
          // it for every turn. A stopped turn did not fail.
          const overflowReported =
            !this.#chatClears.has(end.operationId) &&
            this.#overflowed.delete(end.operationId) &&
            end.status === "unanswered" &&
            end.reason !== "aborted" &&
            end.reason !== "withdrawn";
          if (overflowReported) {
            try {
              this.onChatError(end.reason ?? "Context window exceeded.", {
                requestId: end.operationId,
                stage: "stream",
                messagesPersisted: true,
                classification: "context_overflow"
              });
            } catch (error) {
              console.error("[Think] onChatError threw", error);
            }
          }
          // The extensions' chunk hooks finish inside the turn, as in 0.24.
          await this.#chunkHooks;
          const continued = this.#continued.get(end.operationId);
          this.#continued.delete(end.operationId);
          this.#newReplies.delete(end.operationId);
          this.#turnFinished(
            end.operationId,
            end.status === "done"
              ? "completed"
              : end.reason === "aborted" || end.reason === "withdrawn"
                ? "aborted"
                : "error"
          );
          const streamed = this.#streamed.delete(end.operationId);
          // What the model's call last threw goes with the turn; a `chat()`
          // caller still waiting drops it itself.
          const thrown = this.#thrown.get(end.operationId);
          if (!this.#chatClears.has(end.operationId)) {
            this.#thrown.delete(end.operationId);
          }
          this.#liveCalls.delete(end.operationId);
          this.#toolCalls.delete(end.operationId);
          const clearsAtStart = this.#clearsAtStart.get(end.operationId);
          this.#clearsAtStart.delete(end.operationId);
          // A clear that ran, or runs, while the turn was open.
          const clearedUnder =
            this.#clearing > 0 ||
            (clearsAtStart !== undefined && clearsAtStart !== this.#clears);
          if (end.message) await this.#endStep(end.operationId, end.message);
          else this.#openSteps.delete(end.operationId);
          // A turn that never ran has no response: one stopped while it
          // waited, or input the harness turned away before a model call (a
          // tool result no call waits for, an empty or unknown operation).
          const stoppedByCaller = this.#callerStops.delete(end.operationId);
          // As in 0.24, a turn the chat was cleared under, running or
          // waiting, gets no response hook. Its `chat()` caller is told of
          // the clear, unless it had stopped the turn itself first.
          if (
            end.status === "unanswered" &&
            (end.reason === "aborted" || end.reason === "withdrawn") &&
            clearedUnder
          ) {
            if (!stoppedByCaller && this.#chatClears.has(end.operationId)) {
              this.#chatClears.set(end.operationId, true);
            }
            return;
          }
          // A turn that wrote a message ran, whatever its reason's text.
          if (
            end.status === "unanswered" &&
            end.message === undefined &&
            end.reason !== undefined &&
            // A request a later one took the place of while it waited
            // (`messageConcurrency: "latest"`) never ran either.
            (NEVER_RAN.has(end.reason) || end.reason.startsWith(SUPERSEDED_BY))
          ) {
            return;
          }
          // A request stopped while it waited in the queue never ran: as on
          // Think it gets no response hook. Its run says so (the dispatch
          // marks it); read only for a stopped turn that wrote nothing and
          // never reached `beforeTurn`.
          if (
            end.status === "unanswered" &&
            end.reason === "aborted" &&
            end.message === undefined &&
            continued === undefined &&
            !streamed
          ) {
            const record = await this.harness.inspection(
              this.harness.session().id,
              end.operationId
            );
            const chat = record?.metadata?.chat as
              | { stopped?: unknown }
              | undefined;
            if (chat?.stopped === true) return;
          }
          if (end.status === "unanswered" && end.reason !== "aborted") {
            // As in 0.24, a failed turn is reported to observability: in its
            // stream once the model streamed (a message error too, as the
            // reply pump reports one), in the turn before that. Its messages
            // were placed once it reached `beforeTurn`.
            let error = saidOf(end) ?? "unanswered";
            const stage = streamed ? "stream" : "turn";
            // As in 0.24, the app's `onChatError` hears every failed turn
            // with the turn it failed in, a continuation's included, and
            // the event carries what it returned: a tab's turn, a
            // `saveMessages` turn and a `chat()` caller's alike (that
            // caller's callback is handed the same text). An overflow is
            // reported above, or by `chat()` with its classification.
            const forCaller = this.#chatClears.has(end.operationId);
            if (
              !overflowReported &&
              !(forCaller && this.#overflowed.has(end.operationId))
            ) {
              error = this.#reportChatError(
                end.operationId,
                error,
                {
                  requestId: end.operationId,
                  stage,
                  messagesPersisted: continued !== undefined,
                  ...(continued === true && { continuation: true })
                },
                thrown
              );
              // Kept only for a `chat()` caller that has yet to be told.
              if (!forCaller) this.#chatErrorTexts.delete(end.operationId);
            }
            if (!overflowReported && !forCaller) {
              // As in 0.24: a turn that failed before the model streamed
              // is reported through `onError` as well (its run failed).
              if (!streamed) {
                try {
                  await this.onError(new Error(saidOf(end) ?? "unanswered"));
                } catch {
                  // The default `onError` rethrows what it is given.
                }
              }
            }
            if (streamed) this._emit("message:error", { error });
            this._emit("chat:request:failed", {
              requestId: end.operationId,
              stage,
              messagesPersisted: continued !== undefined,
              error
            });
          }
          // As in 0.24, a turn the app declined to continue
          // (`onChatRecovery`) gets no response hook: the app ended it.
          if (
            end.status === "unanswered" &&
            end.reason === TURN_NOT_CONTINUED
          ) {
            return;
          }
          // As in 0.24: the turn's reply attachments go with its result,
          // and each one this agent can render is posted to the turn's
          // channel as an interim notice first.
          const attachments = this.replyAttachments(end.operationId);
          const turnChannel =
            this.#turnChannel?.operationId === end.operationId
              ? this.#turnChannel.channelId
              : undefined;
          // As in 0.24: a turn that ran on a channel says its final reply
          // was delivered, before its attachments and its response hook.
          if (turnChannel !== undefined) {
            (
              this._emit as unknown as (
                type: string,
                payload: Record<string, unknown>
              ) => void
            ).call(this, "channel:delivered", {
              channel: turnChannel,
              kind: "final",
              turnEnded: true
            });
          }
          this.#respondingContext = responding;
          await deliverReplyAttachments(
            attachments,
            (attachment) => this.renderAttachment(attachment),
            (rendered) =>
              this.deliverNotice(rendered, {
                kind: "interim",
                ...(turnChannel !== undefined && { channel: turnChannel }),
                ...(responding && { thread: responding.thread.id })
              })
          );
          this.#respondingContext = responding;
          // As in 0.24, the response hook runs inside the connection of
          // the tab the turn ran for (its request, or the tool answer that
          // continued it), when that tab is still there.
          const tab =
            end.origin === undefined
              ? undefined
              : this.getConnection(end.origin);
          const respond = (run: () => Promise<void>) =>
            tab
              ? agentContext.run(
                  {
                    agent: this,
                    connection: tab,
                    request: undefined,
                    email: undefined
                  },
                  run
                )
              : run();
          try {
            await respond(async () =>
              this.onChatResponse({
                attachments,
                // As in 0.24, a turn that ended before it wrote anything still
                // reports, with an empty assistant message.
                message: end.message ?? {
                  id: end.messageId ?? crypto.randomUUID(),
                  role: "assistant",
                  parts: []
                },
                requestId: end.operationId,
                // As `beforeTurn` saw it, if the turn got that far: from
                // this isolate, or from the turn's stored result when the
                // hook is called again after a reset.
                continuation: continued ?? end.continuation ?? false,
                status:
                  end.status === "done"
                    ? "completed"
                    : end.reason === "aborted"
                      ? "aborted"
                      : "error",
                ...(end.status === "unanswered" &&
                  end.reason !== undefined && { error: saidOf(end) }),
                // As in 0.24: a hook delivered after a restart for a turn
                // whose reply was stored before it (no model call here).
                ...(continued === undefined &&
                  end.message !== undefined && { recovered: true })
              })
            );
          } finally {
            this.#respondingContext = undefined;
          }
        },
        classifyError: (error, context) =>
          this.#classify(error, context?.operationId)
      }
    });
    // Turns frame their replies to the tabs themselves (H2c): the harness
    // hands them this host from the start, so an RPC turn frames too.
    this.harness.chatDeps("", this.#chatHostDeps());
    this.#chat = new ThinkChat({
      harness: this.harness,
      // Turns frame their own replies and the shared dispatch answers
      // resumes (H2c): ThinkChat keeps the transcript, clear and connect
      // frames.
      turnFrames: false,
      // As in 0.24, replayed only while no attempt sends: a tab that
      // connects during the recovered attempt's stream is offered it.
      recovering: async () => {
        const frame = await buildChatRecoveringFrame(
          this.ctx.storage,
          CHAT_RECOVERING_FRAME,
          Date.now()
        );
        return frame && this.#recoveryAttempts.has(String(frame.id))
          ? null
          : frame;
      },
      // What a tab is sent is this agent's view of the chat, as in 0.24:
      // the messages it holds in memory, bounded by `hydrationByteBudget`.
      // Re-read first when something other than a turn wrote.
      transcript: (reread) => this.#clientTranscript(reread),
      webSockets: {
        getConnections: () => this.getConnections(),
        use: (handlers) => {
          this.#handlers.push(handlers);
        }
      }
    });
    this.harness.observe((session, event) => {
      // A tool's progress, which the harness gives its observers: Think's
      // `onChunk` hears it as the AI SDK's preliminary tool-result.
      if (
        event.type === "chunk" &&
        event.chunk.type === "tool-output-available" &&
        event.chunk.preliminary
      ) {
        this.#dispatchChunk(
          streamPartOf(event.chunk, this.#callsOf(event.operationId), (id) =>
            this.#storedCall(id)
          )
        );
      }
      if (event.type === "prefix-changed") {
        this._emit("chat:prefix:changed", {
          session,
          requestId: event.operationId,
          causes: event.causes
        });
      }
      if (event.type === "run-end") {
        this.#wakeStableWaiters();
        this.#running = undefined;
        this.#ownTurn = undefined;
        this.#actionTurn = undefined;
        this.#extensionTurn = undefined;
        this.#turnMaxSteps = undefined;
      }
      // A settled operation's turn is over: its signal fires if it was cut
      // short, and it is forgotten.
      if (
        event.type === "operation" &&
        (event.status.status === "done" || event.status.status === "unanswered")
      ) {
        this.#turns.delete(event.status.operationId);
        this.#singleTry.delete(event.status.operationId);
        this.#webRequests.delete(event.status.operationId);
        this.#repliesSent.delete(event.status.operationId);
        const grant = this.#grantSignals.get(event.status.operationId);
        if (grant) {
          // As 0.24's turn signal: it fires on a stop, not on a failure.
          if (stoppedStatus(event.status)) grant.abort();
          this.#grantSignals.delete(event.status.operationId);
        }
        this.#messengerContexts.delete(event.status.operationId);
        this.#explicitChannels.delete(event.status.operationId);
        // A call the operation left without an afterToolCall is forgotten.
        for (const [toolCallId, kept] of this.#modelInputs) {
          if (kept.operationId === event.status.operationId) {
            this.#modelInputs.delete(toolCallId);
          }
        }
      }
    });
    this.lifecycle.use(this.harness);
    this.lifecycle.use(this.#config);
    this.lifecycle.use(this.#mediaEviction);
    // `getMessengers()` and `configureChannels()` are the app's, and are
    // read where Think has always read them: at start, after the session,
    // the context and the transcript exist. Channels has to be installed
    // before startup locks the capabilities, so an empty slot is installed
    // at the beginning of startup (the root is not known before), with no
    // call into the app; start fills it.
    this.lifecycle.internal_beforeStartup(() => this.#reserveMessengerSlot());
    // TEMPORARY (the import): the recovered replies think@0.24.0 kept, on
    // the root and in any sub-agent, as 0.24 carried them. A sub-agent
    // posts through the agent that owns the messenger, as in 0.24.
    this.#releasedReplies = releasedReplies({
      tasks: this.tasks,
      storage: this.ctx.storage,
      post: async () => {
        const parent = this.parentPath.at(-1);
        const host = parent
          ? ((await this.parentAgent({
              name: parent.className
            } as unknown as SubAgentClass<Think>)) as unknown as Think)
          : this;
        return (input) => host._cf_deliverRecoveredMessengerReply(input);
      },
      takeUp: (data) => this.#takeUpReleasedRecovery(data)
    });
    const onStart = this.onStart.bind(this);
    this.onStart = async (props?: Props) => {
      if (!this.workspace) {
        this.workspace = new Workspace({ storage: this.ctx.storage });
      }
      const handle = await this.#rootHandle();
      this.session = await this.configureSession(
        new ThinkSession(handle, () => this.context)
      );
      const sessionId = this.session.sessionId;
      this.#context = new Context(handle, {
        blocks: [
          ...(await this.configureContext()),
          ...this.session.internal_takePendingContext()
        ],
        sql: this,
        // As in 0.24: the prompt a release froze (a custom store, or the
        // `_system_prompt` row) is read, never written, so the turns sent
        // before the upgrade are sent it.
        promptStore:
          this.session.internal_promptStore() ??
          new AgentContextProvider(
            this,
            sessionId ? `_system_prompt_${sessionId}` : "_system_prompt"
          )
      });
      await this.#context.load();
      // TEMPORARY: remove in the next minor. The recovered replies
      // think@0.24.0 kept, delivered as deliveries: on the root, and in any
      // sub-agent, where 0.24 kept them by default.
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#releasedReplies.importAll(),
        "Messenger replies an earlier version kept were not carried " +
          "forward on this wake; the next successful wake will carry them."
      );
      // As in 0.24: the catalog is a block of the app's context from
      // the start, so `this.context` shows it before any turn has run.
      await this.#skills.initialize(() => this.getSkills(), this.#context);
      this.harness.observe((session, event) => {
        if (session !== this.harness.session().id) return;
        if (event.type === "reset") {
          this.#transcript.replace([]);
          this.#lastTurnChannel = undefined;
        }
        // A message is applied by the root session's change feed below,
        // which knows an append from an update, as in 0.24.
        if (event.type === "message") this.#wakeStableWaiters();
        // A reset, a delete or a compaction reaches the view through the
        // change feed too (clear, delete, compaction): it re-reads there.
        if (event.type === "reset" || event.type === "transcript") {
          this.#wakeStableWaiters();
        }
      });
      // As in 0.24, the view follows the root session's own change feed:
      // every write, the harness's and one made straight to the session (an
      // app's, or a late tool result on an older reply), reaches it and
      // media eviction, told apart as an append or an update.
      this.#unsubscribeMirror?.();
      this.#unsubscribeMirror = (await this.#rootHandle()).mirror<UIMessage>({
        get: () => this.#transcript.messages,
        set: (messages) => this.#transcript.replace(messages),
        transform: (message) => message as unknown as UIMessage,
        intercept: async (event) => {
          switch (event.type) {
            case "append":
              // An append under the view's tail extends it in place; a
              // branch append moves the path, which a patch cannot express.
              if (
                !event.inserted ||
                event.parentId === undefined ||
                event.parentId ===
                  (this.#transcript.messages.at(-1)?.id ?? null)
              ) {
                return false;
              }
              await this.#transcript.sync();
              return true;
            case "update":
              // An update to a row the view does not hold (an older reply a
              // late tool result lands on) may have put media on a row
              // media eviction already examined.
              if (
                !this.#transcript.messages.some(
                  (message) => message.id === event.message.id
                )
              ) {
                this.#mediaEviction.rowChangedOutsideCache();
              }
              return false;
            case "import":
              this.#transcript.markStale();
              return true;
            case "clear":
              this.#transcript.replace([]);
              this.#transcript.coversActivePath = true;
              return true;
            // think@0.24.0 also refreshed its context's prompt on a
            // compaction; the harness's step loop owns the context and
            // records the change itself.
            case "delete":
            case "compaction":
            case "compact":
              await this.#transcript.sync();
              this.#wakeStableWaiters();
              return true;
            default:
              return false;
          }
        },
        onApplied: (event, message, previous) => {
          if (event.type === "update") {
            // A row that grew may now hold media the cursor has passed; a
            // pass's own rewrites shrink rows and leave it alone.
            // Charged against the budget as 0.24 charged it.
            const grew = previous
              ? cachedMessageBytes(message) - cachedMessageBytes(previous)
              : 0;
            if (grew > 0) {
              this.#transcript.noteGrowth(grew);
              this.#mediaEviction.invalidate();
            }
            return;
          }
          // A budgeted refresh charges each message an overhead on top of
          // its bytes, so growth is charged the same way.
          this.#transcript.noteGrowth(
            cachedMessageBytes(message) + HYDRATION_MESSAGE_OVERHEAD_BYTES
          );
          this.#mediaEviction.noteAppend();
        }
      });
      this.#onStartDegradations = [];
      // As in 0.24: a transcript that cannot be read must not stop the
      // agent from starting; it starts with an empty view.
      const hydrated = await this.#bestEffortStartStep(
        "transcript-hydration",
        () => this.#sync(),
        "The agent is starting with an empty in-memory message view; " +
          "persisted history is untouched."
      );
      if (!hydrated) this.#transcript.replace([]);
      // As in 0.24: the app's extensions load once the transcript is read
      // (after its skills), so `getExtensions()` sees the conversation.
      if (this.extensionLoader) {
        this.extensionManager = createThinkExtensionManager({
          loader: this.extensionLoader,
          storage: this.ctx.storage,
          agentClassName: this.constructor.name,
          agentId: this.ctx.id.toString(),
          agentPath: this.selfPath,
          rootJurisdiction: this._cf_rootJurisdictionOptions()?.jurisdiction,
          exports: (
            this.ctx as unknown as { exports?: Record<string, unknown> }
          ).exports
        });
        await loadThinkExtensions(
          this.extensionManager,
          this.getExtensions(),
          this.#context
        );
      }
      // As in 0.24: the channels and messengers, read once, on the root,
      // after the session, the context blocks and the transcript: an
      // override may read any of them.
      if (this.parentPath.length === 0) {
        const resolved = resolveChannels(
          await this.configureChannels(),
          this.getMessengers() as ThinkMessengers
        );
        this.#channels = resolved.channels;
        const slot = this.#messengerSlot;
        if (slot && slot.ids.length === 0) {
          await slot.fill(resolved.messengers as ThinkMessengers);
        }
        this.#messengers = slot && slot.ids.length > 0 ? slot : undefined;
      }
      this.#installProtocol();
      // What a release left, carried before the app's onStart (it may read a
      // submission): the request context; the submissions, a running one
      // with its own turn's run; the chat turns left; the agent-tool runs,
      // whose running ones end here (nothing of this version owns them).
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#carryReleasedLastTerminal(),
        "The end of the last failed turn an earlier version kept was not " +
          "carried forward on this wake; the next successful wake will carry it."
      );
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#carryReleasedRequestContext(),
        "The request context an earlier version stored was not carried " +
          "forward on this wake; the next successful wake will carry it."
      );
      // A reply the release was in the middle of comes first: it holds
      // the lane, and the submissions queued behind it follow it, as they
      // did on the release. A running submission's own turn is carried
      // with its submission.
      let withSubmissions = false;
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        async () => {
          withSubmissions = await this.#carryReleasedChatTurns("unowned");
          await this.#carryReleasedFiberTurnsAhead();
        },
        "Chat turns an earlier version was running were not carried " +
          "forward on this wake; the next successful wake will carry them."
      );
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#carryReleasedSubmissions(),
        "Submissions an earlier version stored were not carried forward on " +
          "this wake; the next successful wake will carry them."
      );
      if (withSubmissions) {
        // A turn whose submission was not moved is carried on its own.
        await this.#bestEffortStartStep(
          "durable-work-recovery",
          () => this.#carryReleasedChatTurns("all"),
          "Chat turns an earlier version was running were not carried " +
            "forward on this wake; the next successful wake will carry them."
        );
      }
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#fireReleasedOwedHooks(),
        "Response hooks an earlier version left owed were not fired on " +
          "this wake; the next successful wake will fire them."
      );
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#carryReleasedAgentToolRuns(),
        "Agent-tool runs an earlier version stored were not carried forward " +
          "on this wake; the next successful wake will carry them."
      );
      await onStart(props);
      await this.#runOwedHooksAfterStart();
      // Best-effort, as in 0.24: a getScheduledTasks() that throws must
      // not stop the agent from starting.
      // As in 0.24: what a release stored for actions (ledger rows, parked
      // approvals, resolved pauses) becomes runs, once, before the sweep.
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        // Read only when 0.24 ran since the last carry (the first start
        // after an upgrade, and after each rollback).
        async () =>
          this._releaseRanSince &&
          (await migrateLegacyActionRecords(this.ctx.storage, this.tasks)),
        "Action records an earlier version stored were not carried forward."
      );
      // As 0.24 did at the next interaction: the durable pauses a release
      // had resolved but not yet written into the transcript.
      await this.#bestEffortStartStep(
        "durable-work-recovery",
        () => this.#writeReleasedResolvedPauses(),
        "Resolved durable pauses an earlier version kept were not written."
      );
      // Decisions a reset left waiting for their parking reply: that turn
      // is recovered or gone now, so each is reported again.
      this.#reportAwaitingDecisions();
      // As in 0.24: expired action ledger rows are deleted at start.
      try {
        await this.#sweepActionLedger();
      } catch (error) {
        console.error("[Think] The action ledger was not swept", error);
      }
      await this.#bestEffortStartStep(
        "scheduled-task-reconcile",
        () => this.internal_reconcileScheduledTasks(),
        "Declared scheduled tasks were not reconciled on this wake; the " +
          "next successful wake will reconcile them."
      );
    };
  }

  /**
   * The chat turns a release was running when the upgrade came: each is a
   * Tasks run under the release's definition, with what the turn stashed in
   * storage under its run id. Each becomes this harness's operation, cut
   * off, so it is recovered as any interrupted turn is: `onChatRecovery` is
   * asked, with the stash, and the question is answered. The release's run
   * and stash go.
   */
  /**
   * @param which - "unowned": every turn but a running submission's (that
   * one is carried with its submission). "all": what is left.
   * @returns Whether a turn was left for its submission.
   */
  async #carryReleasedChatTurns(which: "unowned" | "all"): Promise<boolean> {
    const runs = this.#releasedChatTurns();
    if (runs.length === 0) return false;
    const owned =
      which === "unowned"
        ? (this.#releasedRunningSubmissionRequests() ?? new Set<string>())
        : new Set<string>();
    let left = false;
    for (const run of runs) {
      const requestId = this.#releasedRequestOf(run);
      if (requestId !== undefined && owned.has(requestId)) {
        left = true;
        continue;
      }
      if (requestId !== undefined) {
        await this.#importReleasedTurn(requestId, {
          persisted: await this.ctx.storage.get(
            `__cf_chat_turn_snapshot:${run.runId}`
          ),
          createdAt: run.createdAt,
          ...(run.startedAt !== undefined && { startedAt: run.startedAt }),
          finished: () => this.#dropReleasedChatTurn(run)
        });
      }
      await this.#dropReleasedChatTurn(run);
    }
    return left;
  }

  /**
   * A turn the release kept as a fiber (a sub-agent's shape) is taken up
   * when its fiber is recovered, after this start. With submissions queued
   * behind it that is too late: they would run first. So it is carried
   * here, ahead of them, and its fiber finds it carried. A running
   * submission's own turn goes with its submission.
   */
  async #carryReleasedFiberTurnsAhead(): Promise<void> {
    // Only when the release ran since the last carry: its kept rows are
    // not a reason to look for its fibers at every start.
    if (!this._releaseRanSince) return;
    const sql = this.ctx.storage.sql;
    if (
      !tableExists(sql, "cf_think_submissions") ||
      sql.exec("SELECT 1 FROM cf_think_submissions LIMIT 1").toArray()
        .length === 0
    ) {
      return;
    }
    const owned = this.#releasedRunningSubmissionRequests() ?? new Set();
    const prefix = `${RELEASED_CHAT_TURN_DEFINITION}:`;
    // Still in the release's own fiber table (this start's carry of that
    // table comes later), or already carried as a fiber run.
    const fibers = new Map<string, { persisted: unknown; createdAt: number }>();
    for (const fiber of legacyOpenFibers(this.ctx.storage, prefix)) {
      fibers.set(fiber.name, {
        persisted: fiber.snapshot,
        createdAt: fiber.createdAt
      });
    }
    for (const record of this.tasks.peekList({
      definition: FIBER_TASK,
      status: ["pending", "running"]
    })) {
      const name = this.tasks.inputOf<{ name?: unknown }>(record.runId)?.name;
      if (typeof name !== "string" || !name.startsWith(prefix)) continue;
      fibers.set(name, {
        persisted: this.tasks.checkpointOf(record.runId, "snapshot"),
        createdAt: record.createdAt
      });
    }
    for (const [name, fiber] of fibers) {
      const requestId = name.slice(prefix.length);
      if (owned.has(requestId)) continue;
      const operationId = await this.#importReleasedTurn(requestId, fiber);
      // Its fiber is told, durably, what became of the turn: the operation
      // it went on as, or that it was already finished (its reply stored,
      // only its response hook owed). Either way the fiber, recovered
      // later, has nothing more to do.
      this.ctx.storage.kv.put(
        RELEASED_FIBER_SUBMISSION_PREFIX + requestId,
        operationId ?? RELEASED_FIBER_TURN_FINISHED
      );
    }
  }

  /**
   * A chat turn a release ran as a fiber (think@0.24.0 in a sub-agent, and
   * older releases everywhere), carried forward as a fiber run: recovered
   * like its Tasks run would be. Every other fiber is the app's.
   * @internal
   */
  protected override async _handleInternalFiberRecovery(
    ctx: FiberRecoveryContext
  ): Promise<boolean> {
    const prefix = `${RELEASED_CHAT_TURN_DEFINITION}:`;
    if (!ctx.name.startsWith(prefix)) return false;
    const requestId = ctx.name.slice(prefix.length);
    // A submission's turn was carried with its submission at start, as
    // that submission's operation, with what this fiber stashed: the fiber
    // has nothing more to give.
    const kv = this.ctx.storage.kv;
    const carried = RELEASED_FIBER_SUBMISSION_PREFIX + requestId;
    const submissionId = kv.get<string>(carried);
    if (submissionId !== undefined) kv.delete(carried);
    // The note is written before the submission's operation: when that
    // import failed there is no operation, and the turn is carried here.
    if (
      submissionId !== RELEASED_FIBER_TURN_FINISHED &&
      (submissionId === undefined ||
        !(await this.harness.inspection(
          this.harness.session().id,
          submissionId
        )))
    ) {
      await this.#importReleasedTurn(requestId, {
        persisted: ctx.snapshot,
        createdAt: ctx.createdAt
      });
    }
    // An agent-tool run that waited for this turn is the turn's run now:
    // what its row held goes onto it, and the row goes.
    await this.#carryReleasedAgentToolRuns();
    return true;
  }

  /**
   * A release's open chat turn becomes this version's, cut off, under the
   * id its tab knows it by: its frames, and its end, name that request.
   */
  async #importReleasedTurn(
    requestId: string,
    turn: {
      persisted: unknown;
      createdAt: number;
      startedAt?: number;
      /** Drops the release's run of a turn that turns out to be finished. */
      finished?: () => Promise<void>;
    }
  ): Promise<string | undefined> {
    if (await this.#settleReleasedTurn(requestId, turn.finished)) {
      return undefined;
    }
    const session = this.harness.session().id;
    // The turn of an agent-tool run the release left open carries on as
    // that run's turn, so its parent still gets its result.
    const toolRun = releasedAgentToolRunOfRequest(
      this.ctx.storage.sql,
      RELEASED_THINK_AGENT_TOOL_TABLES.runs,
      requestId
    );
    const { user } = unwrapChatFiberSnapshot(
      "__cfThinkChatFiberSnapshot",
      turn.persisted
    );
    const operationId = toolRun ? agentToolTurnId(toolRun.runId) : requestId;
    await this.#storeReleasedPartial(requestId, operationId);
    await this.harness.importInterruptedTurn(session, {
      operationId,
      ...(user !== null && { stash: user as TaskJson }),
      createdAt: turn.createdAt,
      ...(turn.startedAt !== undefined && { startedAt: turn.startedAt }),
      dispatched: toolRun
        ? {
            metadata: {
              agentTool: {
                runId: toolRun.runId,
                startMessageId: null,
                ...(toolRun.terminalOnly && { terminalOnly: true })
              },
              // Its reply's stream is kept for its parent, as every
              // agent-tool turn's is.
              chat: { keepStream: true }
            }
          }
        : {}
    });
    if (toolRun) this.#turns.set(operationId, { trigger: "agent-tool" });
    return operationId;
  }

  /**
   * What a release's turn had streamed when the upgrade cut it off is
   * stored as its reply, as the release stores a stream that lost its
   * producer: the carried turn then continues that reply, so nothing a tab
   * was shown is lost. The release's stream is closed.
   */
  async #storeReleasedPartial(
    requestId: string,
    operationId: string
  ): Promise<void> {
    const released = new ReplyStreams({
      streamStarted: () => {},
      streamEnded: () => {},
      originMessageIds: () => undefined,
      transaction: (fn) => this.ctx.storage.transactionSync(fn)
    });
    released.open(
      this.streams,
      this.sql.bind(this),
      () => this.parentPath.length > 0
    );
    // The release streamed its replies into the default Streams tables;
    // this version's are the harness's own. Its stream is moved over first.
    await this.harness.adoptStreamTagged(requestId);
    const stream = released.latestStreamInfoForRequest(requestId);
    if (!stream || (stream.status !== "streaming" && !stream.cutOff)) return;
    const handle = await this.#rootHandle();
    const stored = await released.persistOrphan(stream.id, {
      store: {
        getMessage: async (id) =>
          ((await handle.getMessage(id)) as UIMessage | null) ?? null,
        appendMessage: async (message, parentId) => {
          await handle.appendMessage(message as never, {
            ...(parentId !== undefined && { parentId })
          });
        },
        updateMessage: async (message) => {
          await handle.upsertMessage(message as never);
        }
      },
      // The carried turn settles what the reply left open, as any
      // interrupted turn's recovery does.
      settle: (message) => message
    });
    released.complete(stream.id);
    // The app's `onChatRecovery` is told what was streamed, as the release
    // told it. In memory: the recovery runs in this isolate, right after.
    const reply = stored ? await handle.getMessage(stored) : null;
    if (reply) {
      this.#releasedPartials.set(operationId, reply as unknown as UIMessage);
    }
  }

  /**
   * The reply each carried turn's release had streamed, as stored, until
   * its recovery.
   */
  readonly #releasedPartials = new Map<string, UIMessage>();

  /**
   * A release's turn that had stored its reply and was cut off in its
   * response hook is finished: the release kept the hook it owed under a
   * key, with the reply's id. Nothing is asked of the model again. The hook
   * runs, marked recovered, as the release runs it, and then the key goes.
   *
   * `finish` writes that the turn is over (its run dropped, its submission
   * settled) BEFORE the hook runs: a reset while the hook runs then finds a
   * finished turn, never one to answer again. The hook itself is delivered
   * at least once, as on the release: cut off, it is owed still.
   */
  async #settleReleasedTurn(
    requestId: string,
    finish?: (messageId: string) => Promise<void>
  ): Promise<string | undefined> {
    // One settling per request in an isolate: the key goes only after the
    // hook returned, so a second reader that finds it while the hook is
    // still owed or running joins that one and does not start it again.
    const settling = this.#settlingReleasedTurns.get(requestId);
    if (settling) return settling;
    const settled = this.#settleReleasedTurnOnce(requestId, finish);
    this.#settlingReleasedTurns.set(requestId, settled);
    // Nothing to settle (no key, or its reply is not stored): the request
    // is free for its recovery.
    const free = () => this.#settlingReleasedTurns.delete(requestId);
    void settled.then((messageId) => {
      if (messageId === undefined) free();
    }, free);
    return settled;
  }

  readonly #settlingReleasedTurns = new Map<
    string,
    Promise<string | undefined>
  >();

  /** Whether the app's `onStart` has run in this isolate. */
  #appStarted = false;

  /** The owed hooks found before the app's `onStart` ran, in order. */
  readonly #owedHooksAfterStart: Array<() => Promise<void>> = [];

  /**
   * Run the hooks a release left owed that were found while this agent was
   * still starting. think@0.24.0 replays them after the app's `onStart`, so
   * a hook finds what `onStart` set up.
   */
  async #runOwedHooksAfterStart(): Promise<void> {
    this.#appStarted = true;
    for (const run of this.#owedHooksAfterStart.splice(0)) {
      try {
        await run();
      } catch (error) {
        console.error(
          "[Think] A response hook a released version left owed was not settled",
          error
        );
      }
    }
  }

  async #settleReleasedTurnOnce(
    requestId: string,
    finish?: (messageId: string) => Promise<void>
  ): Promise<string | undefined> {
    const key = RELEASED_OWED_RESPONSE_HOOK_PREFIX + requestId;
    const owed = await this.ctx.storage.get<{
      messageId?: string;
      continuation?: boolean;
      status?: "completed" | "error" | "aborted";
      error?: string;
    }>(key);
    if (!owed?.messageId) return undefined;
    const message = await (await this.#rootHandle()).getMessage(owed.messageId);
    if (!message) return undefined;
    await finish?.(owed.messageId);
    const run = async () => {
      try {
        await this.onChatResponse({
          // After a restart the turn's attachments are gone, as on the
          // release.
          attachments: [],
          message: message as UIMessage,
          requestId,
          continuation: owed.continuation === true,
          status: owed.status ?? "completed",
          ...(owed.error !== undefined && { error: owed.error }),
          recovered: true
        });
      } catch (error) {
        // As think@0.24.0: a hook that throws is reported here and not run
        // again on every wake.
        console.error("[Think] onChatResponse error:", error);
      }
      try {
        await this.ctx.storage.delete(key);
      } finally {
        this.#settlingReleasedTurns.delete(requestId);
      }
    };
    // The turn is finished from here. Its hook runs after the app's
    // `onStart`, as on the release: at once when the agent has started,
    // else when its start gets there.
    if (this.#appStarted) await run();
    else this.#owedHooksAfterStart.push(run);
    return owed.messageId;
  }

  /**
   * The response hooks a release left owed for turns that have no run
   * left (the reply was stored and the isolate went before the hook
   * returned): each is fired once, and its key dropped. A turn that still
   * has a run or a fiber to recover is settled by that recovery, which
   * reads the key itself. One prefix read per start, as in 0.24.
   */
  async #fireReleasedOwedHooks(): Promise<void> {
    const owed = await this.ctx.storage.list({
      prefix: RELEASED_OWED_RESPONSE_HOOK_PREFIX
    });
    if (owed.size === 0) return;
    for (const key of owed.keys()) {
      const requestId = key.slice(RELEASED_OWED_RESPONSE_HOOK_PREFIX.length);
      const recovering = this.tasks.peekList({
        definition: FIBER_TASK,
        status: ["pending", "running"],
        input: { name: `${RELEASED_CHAT_TURN_DEFINITION}:${requestId}` },
        limit: 1
      });
      if (recovering.length > 0) continue;
      // Still open as an operation under that request: its own end runs
      // the hook, once. The key goes, or a later start would run it again.
      const carried = await this.harness.session().inspect(requestId);
      if (carried?.status === "queued" || carried?.status === "running") {
        await this.ctx.storage.delete(key);
        continue;
      }
      // A key whose reply is not stored reports nothing, and goes.
      if ((await this.#settleReleasedTurn(requestId)) === undefined) {
        await this.ctx.storage.delete(key);
      }
    }
  }

  /** The chat-turn runs a release left open. */
  #releasedChatTurns() {
    return this.tasks.peekList({
      definition: RELEASED_CHAT_TURN_DEFINITION,
      status: ["pending", "running"]
    });
  }

  /** The request a release's chat-turn run answers. */
  #releasedRequestOf(run: { readonly runId: string }): string | undefined {
    const requestId = this.tasks.inputOf<{ requestId?: unknown }>(
      run.runId
    )?.requestId;
    return typeof requestId === "string" ? requestId : undefined;
  }

  /** What a release's chat turn had stashed, from its snapshot. */
  async #releasedStashOf(run: {
    readonly runId: string;
  }): Promise<{ stash?: TaskJson }> {
    const { user } = unwrapChatFiberSnapshot(
      "__cfThinkChatFiberSnapshot",
      await this.ctx.storage.get(`__cf_chat_turn_snapshot:${run.runId}`)
    );
    return user !== null ? { stash: user as TaskJson } : {};
  }

  /** The operation holds the turn now: the release's run must not run. */
  async #dropReleasedChatTurn(run: { readonly runId: string }): Promise<void> {
    await this.tasks.cancel(run.runId, "carried forward");
    this.tasks.deleteRun(run.runId);
    await this.ctx.storage.delete(`__cf_chat_turn_snapshot:${run.runId}`);
  }

  /**
   * A Think from an earlier release kept the end of its last failed turn
   * under one key, for a tab that was away. Carried once into the chat's
   * record of its last requests' ends, which a tab's resume reads.
   */
  #carryReleasedLastTerminal(): void {
    const kv = this.ctx.storage.kv;
    const last = kv.get<ChatTerminalRecord>(CHAT_LAST_TERMINAL_KEY);
    if (last === undefined) return;
    recordRecentChatTerminal(kv, {
      id: last.requestId,
      body: last.body,
      done: true,
      error: true,
      ...(last.messageIds && { messageIds: last.messageIds })
    });
    kv.delete(CHAT_LAST_TERMINAL_KEY);
  }

  /**
   * A Think from an earlier release kept the last request's client tools
   * and body in `think_config` (`lastClientTools`, `lastBody`): carried
   * once into the session's request context, which turns read. The keys
   * stay: that release reads them again after a rollback (a continuation
   * pending there runs with its client tools). What marks them as carried
   * is kept, so the same values are not carried twice; values that release
   * writes after a rollback are other values, and are carried.
   * `clearMessages()` leaves the keys, as 0.24's left them; a tab's clear
   * removes them and the mark, as 0.24's removed them. One over the row
   * budget is not kept.
   */
  async #carryReleasedRequestContext(): Promise<void> {
    // Only that release writes these keys, and it leaves its mark when it
    // starts: an object it has not run on since has nothing new to carry.
    if (!this._releaseRanSince) return;
    const lastClientTools = this.#config.get("lastClientTools");
    const lastBody = this.#config.get("lastBody");
    if (lastClientTools === undefined && lastBody === undefined) return;
    const kv = this.ctx.storage.kv;
    const carried = releasedContextMark(lastClientTools, lastBody);
    if (kv.get<string>(RELEASED_REQUEST_CONTEXT_CARRIED_KEY) === carried) {
      return;
    }
    try {
      // Not the values carried before: that release wrote them since (a
      // request it took after a rollback), so they are the chat's newest.
      const handle = await this.#rootHandle();
      const context = requestContextFromLegacy(lastClientTools, lastBody);
      const storable = storableRequestContext(context);
      await handle.internal_setConfig(CHAT_REQUEST_CONTEXT_KEY, storable);
      // Too large to store: this isolate still runs with it, as 0.24
      // kept what it read in memory.
      if (storable === null && context !== null) {
        this.harness.keepRequestContext(this.harness.session().id, context);
      }
    } finally {
      kv.put(RELEASED_REQUEST_CONTEXT_CARRIED_KEY, carried);
    }
  }

  /**
   * A tab cleared the chat: the request context an earlier release kept
   * goes with this version's (think 0.24's clear from a tab deleted both
   * keys; `clearMessages()` leaves them, as its own did).
   */
  #clearReleasedRequestContext(): void {
    if (
      this.#config.get("lastClientTools") === undefined &&
      this.#config.get("lastBody") === undefined
    ) {
      return;
    }
    this.#config.delete("lastClientTools");
    this.#config.delete("lastBody");
    this.ctx.storage.kv.delete(RELEASED_REQUEST_CONTEXT_CARRIED_KEY);
  }

  /**
   * Move the submissions a release kept in `cf_think_submissions` into the
   * harness's runs, once (the table stays, emptied): a pending one runs in its
   * turn, a settled one keeps its status, key, metadata and times. One the
   * release left running is recovered with its turn when the turn's run is
   * there (`#carryReleasedChatTurns`); with none, it is asked again from its
   * question when its messages were not applied yet, and ends interrupted
   * when they were, as 0.24 ended a submission whose turn it could not
   * recover. The item the release queued to run each one goes with it.
   */
  async #carryReleasedSubmissions(): Promise<void> {
    // Read only when the release ran since the last carry.
    if (!this._releaseRanSince) return;
    const rows = this.#releasedSubmissionRows();
    // An emptied table stays (below): nothing to move.
    if (rows === undefined || rows.length === 0) return;
    // The running one first: it holds the lane, and the pending ones follow.
    rows.sort(
      (a, b) => Number(b.status === "running") - Number(a.status === "running")
    );
    const session = this.harness.session().id;
    // The turn a running submission was in, by its request.
    const turns = new Map(
      this.#releasedChatTurns().map((run) => [
        this.#releasedRequestOf(run),
        run
      ])
    );
    let failed = 0;
    /** Carried as done from the release in place of an open copy here. */
    const reportWhenCarried = new Set<string>();
    for (const row of rows) {
      try {
        // The rows stay in the release's table, so a carry after a rollback
        // meets the ones it carried before. One this version still holds
        // open that the release has ended since is ended as the release
        // ended it, without running; any other is left as it is.
        const mine = await this.harness.inspection(session, row.submission_id);
        if (mine !== undefined) {
          // Still open here, or stopped for this at a start that a reset
          // cut short before the record was replaced.
          const unfinished =
            !isTerminalSubmissionStatus(submissionInspection(mine).status) ||
            ("abortReason" in mine && mine.abortReason === ENDED_BY_RELEASE);
          // The release left it alone: this version was running it when
          // the rollback came. Its own run is taken up again, as any turn
          // a reset cut; one that has ended since tells the row.
          if ((row.status as string) === RELEASED_RUNNING_HERE) {
            if (!unfinished) {
              this.#tellReleaseOfEnd(submissionInspection(mine));
            }
            continue;
          }
          const open = row.status === "pending" || row.status === "running";
          // The release's own turn for it: its recovery or its run during
          // the rollback, under whatever request it had renamed it to.
          const releasedTurn =
            row.status === "running" && row.request_id !== null
              ? turns.get(row.request_id)
              : undefined;
          const releasedFiber =
            !releasedTurn &&
            row.status === "running" &&
            row.request_id !== null &&
            this.#releasedFiberTurnWaits(row.request_id);
          const finishedThere =
            unfinished &&
            (releasedTurn || releasedFiber) &&
            row.request_id !== null &&
            (
              await this.ctx.storage.get<{ messageId?: string }>(
                RELEASED_OWED_RESPONSE_HOOK_PREFIX + row.request_id
              )
            )?.messageId !== undefined;
          if (finishedThere) {
            // The release had stored the whole reply and only its response
            // hook was owed. This version's own copy, which never ran, goes
            // (told to nobody) and the release's is carried as done, below;
            // its end is then reported here, once, so whoever waits for it
            // (a workflow) hears it.
            await this.#dropOwnCopy(session, row.submission_id);
            reportWhenCarried.add(row.submission_id);
          } else if (
            unfinished &&
            (releasedTurn || releasedFiber) &&
            row.request_id !== null
          ) {
            // The release was in the middle of it at the roll-forward. What
            // it streamed is what the user saw: it is stored. This version's
            // own copy stands, in its place in the queue, and answers after
            // it; the release's turn is not a second run.
            await this.#storeReleasedPartial(row.request_id, row.submission_id);
            // The item the release was running it from goes, as for every
            // carried submission: this version runs it.
            await this.#dropReleasedSubmission(row.submission_id);
            // What the release's turn stashed for its recovery is kept for
            // this one's.
            const { stash } = releasedTurn
              ? await this.#releasedStashOf(releasedTurn)
              : {
                  stash: unwrapChatFiberSnapshot(
                    "__cfThinkChatFiberSnapshot",
                    this.#releasedFiberSnapshot(row.request_id)
                  ).user as TaskJson | null
                };
            if (stash !== undefined && stash !== null) {
              this.ctx.storage.kv.put(
                RELEASED_SUBMISSION_STASH_PREFIX + row.submission_id,
                stash
              );
            }
            // Its turn here is then a recovery: the app's `onChatRecovery`
            // decides, with what the release streamed and stashed, before
            // the model is asked.
            await this.harness.markInterrupted(session, row.submission_id);
            // The release's row says what is true again: the submission
            // waits. Left as running with its turn gone, the release would
            // end it as an error at another rollback; waiting, it runs it.
            this.ctx.storage.sql.exec(
              `UPDATE cf_think_submissions
               SET status = 'pending', started_at = NULL, request_id = NULL
               WHERE submission_id = ? AND status = 'running'`,
              row.submission_id
            );
            if (releasedTurn) {
              await this.#dropReleasedChatTurn(releasedTurn);
            } else {
              this.ctx.storage.kv.put(
                RELEASED_FIBER_SUBMISSION_PREFIX + row.request_id,
                row.submission_id
              );
            }
            continue;
          } else {
            // Ended here: the release's turn is not a second run of it,
            // and the item the release ran it from goes.
            await this.#dropReleasedSubmission(row.submission_id);
            if (releasedTurn) {
              await this.#dropReleasedChatTurn(releasedTurn);
            } else if (releasedFiber && row.request_id !== null) {
              this.ctx.storage.kv.put(
                RELEASED_FIBER_SUBMISSION_PREFIX + row.request_id,
                row.submission_id
              );
            }
            if (unfinished && !open) {
              await this.#endAsTheReleaseEnded(session, row);
            } else if (!unfinished && open) {
              // Ended here, and the release's row never heard (a reset
              // fell between the end and the write to the row): it is told
              // now, so the release does not run it after a rollback.
              this.#tellReleaseOfEnd(submissionInspection(mine));
            }
            continue;
          }
        }
        const turn =
          row.status === "running" && row.request_id !== null
            ? turns.get(row.request_id)
            : undefined;
        // What a run cannot hold of the release's metadata is dropped
        // field by field, as 0.24's own move of these rows did.
        const metadata = legacySubmissionAppMetadata(row);
        const submission = {
          ...(row.idempotency_key !== null && {
            idempotencyKey: row.idempotency_key
          }),
          ...(Object.keys(metadata).length > 0 && { metadata })
        };
        // Its turn is a fiber the release left (a sub-agent's shape), taken
        // up after this start: the submission carries on as that turn, as
        // with a Tasks run, and the fiber finds it carried.
        const fiber =
          !turn &&
          row.status === "running" &&
          row.request_id !== null &&
          this.#releasedFiberTurnWaits(row.request_id);
        // Its reply was stored and only its response hook was owed: the
        // hook runs, marked recovered, and the submission is done with that
        // reply. Nothing is asked of the model.
        const turnRequest = row.request_id;
        const replied =
          (turn || fiber) && turnRequest !== null
            ? await this.#settleReleasedTurn(turnRequest, async (messageId) => {
                const messages: unknown = JSON.parse(row.messages_json);
                // The structured answer the release kept with its row when
                // the turn ended goes with the submission, for the
                // workflow that waits for it.
                const answer = legacySubmissionAnswer(row, metadata);
                await this.harness.importSubmission(session, {
                  operationId: row.submission_id,
                  state: "done",
                  messages: Array.isArray(messages)
                    ? (messages as UIMessage[])
                    : [],
                  ...submission,
                  ...(answer !== undefined && {
                    metadata: {
                      ...metadata,
                      [SUBMISSION_PROGRESS_KEY]: { output: answer }
                    }
                  }),
                  createdAt: row.created_at,
                  ...(row.started_at !== null && {
                    startedAt: row.started_at
                  }),
                  settledAt: Date.now(),
                  messageId
                });
                if (turn) await this.#dropReleasedChatTurn(turn);
                // Its fiber, taken up after this start, finds it carried.
                if (fiber) {
                  this.ctx.storage.kv.put(
                    RELEASED_FIBER_SUBMISSION_PREFIX + turnRequest,
                    row.submission_id
                  );
                }
                await this.#dropReleasedSubmission(row.submission_id);
              })
            : undefined;
        if (replied !== undefined) {
          if (reportWhenCarried.has(row.submission_id)) {
            const ended = await this.harness.inspection(
              session,
              row.submission_id
            );
            if (ended) await this.#submissionStatus(ended);
          }
          continue;
        }
        if (fiber && row.request_id !== null) {
          // The fiber is named by the turn's request, which the release's
          // own recovery may have renamed since the submission began: it
          // is told, durably, that its turn went on as this submission.
          this.ctx.storage.kv.put(
            RELEASED_FIBER_SUBMISSION_PREFIX + row.request_id,
            row.submission_id
          );
          const { user } = unwrapChatFiberSnapshot(
            "__cfThinkChatFiberSnapshot",
            this.#releasedFiberSnapshot(row.request_id)
          );
          // What the release had streamed is kept (its stream is tagged
          // with the turn's request).
          await this.#storeReleasedPartial(row.request_id, row.submission_id);
          await this.harness.importInterruptedTurn(session, {
            operationId: row.submission_id,
            // What the turn stashed for its recovery, from the fiber.
            ...(user !== null && { stash: user as TaskJson }),
            createdAt: row.created_at,
            ...(row.started_at !== null && { startedAt: row.started_at }),
            submission
          });
          // This version holds its turn now: see below.
          this.#tellReleaseOfStart(row.submission_id);
          await this.#dropReleasedSubmission(row.submission_id);
          continue;
        }
        if (turn) {
          // Its turn was running: the submission is recovered with it, and
          // what it had streamed is kept.
          await this.#storeReleasedPartial(
            row.request_id ?? row.submission_id,
            row.submission_id
          );
          await this.harness.importInterruptedTurn(session, {
            operationId: row.submission_id,
            ...(await this.#releasedStashOf(turn)),
            createdAt: row.created_at,
            ...(row.started_at !== null && { startedAt: row.started_at }),
            submission
          });
          // This version holds its turn now (its stream and its run are
          // taken over here, before the turn is attempted): the release's
          // row says so at once. Left as running, a rollback before the
          // attempt would have the release end it as interrupted, with
          // nothing left to recover it from.
          this.#tellReleaseOfStart(row.submission_id);
          await this.#dropReleasedChatTurn(turn);
          await this.#dropReleasedSubmission(row.submission_id);
          continue;
        }
        // Messages that do not parse: a submission still to run fails, as
        // it did in 0.24 when its turn came; a settled one keeps its end.
        let messages: unknown;
        try {
          messages = JSON.parse(row.messages_json);
        } catch {
          messages = undefined;
        }
        // A running row the release had not marked applied may still have
        // stored its messages (it stopped between the two writes). As the
        // release decided it: with any of them in the conversation the
        // submission is not run again.
        let stored = 0;
        const own = Array.isArray(messages) ? (messages as UIMessage[]) : [];
        if (row.status === "running" && row.messages_applied_at === null) {
          const handle = await this.#rootHandle();
          for (const message of own) {
            if (await handle.getMessage(message.id)) stored++;
          }
        }
        const applied = row.messages_applied_at !== null || stored > 0;
        // Its questions, when the release stored them, are part of the
        // conversation the release left, answered or not (one it stopped
        // before any reply): a turn of this version's own that a rollback
        // cut before them is not taken up past them.
        if (applied) this.harness.noteCarriedMessages(own.map((m) => m.id));
        const state =
          row.status === "completed"
            ? "done"
            : row.status === "pending" || (row.status === "running" && !applied)
              ? "queued"
              : row.status === "error" || row.status === "running"
                ? "failed"
                : "aborted";
        const broken = !Array.isArray(messages) && state === "queued";
        await this.harness.importSubmission(session, {
          operationId: row.submission_id,
          state: broken ? "failed" : state,
          messages: Array.isArray(messages) ? (messages as UIMessage[]) : [],
          ...submission,
          createdAt: row.created_at,
          ...(row.started_at !== null && { startedAt: row.started_at }),
          ...(row.completed_at !== null && { settledAt: row.completed_at }),
          ...(broken
            ? { reason: SUBMISSION_MESSAGES_INVALID }
            : row.status === "running"
              ? {
                  reason:
                    stored > 0 && stored < own.length
                      ? SUBMISSION_PARTLY_APPLIED
                      : SUBMISSION_INTERRUPTED
                }
              : row.status === "skipped"
                ? { reason: SKIPPED_BY_RESET }
                : row.error_message !== null && { reason: row.error_message }),
          ...(row.message_id != null && { messageId: row.message_id })
        });
        // A submission the upgrade itself ends (its turn is gone, or its
        // messages do not parse) is reported as 0.24 reported the end it
        // gives one at start: the events, the workflow, the app's hook.
        if ((broken || state === "failed") && row.status !== "error") {
          const ended = await this.harness.inspection(
            session,
            row.submission_id
          );
          if (ended) await this.#submissionStatus(ended);
        }
      } catch (error) {
        // Left in the old table for the next start; the rest still move.
        failed++;
        console.error(
          `[Think] Submission ${row.submission_id} was not moved`,
          error
        );
        continue;
      }
      await this.#dropReleasedSubmission(row.submission_id);
    }
    // The table stays, empty: the release still reads it after a rollback.
    if (failed > 0) {
      console.error(`[Think] ${failed} submissions stay for the next start`);
      this._releaseCarryNotDone();
    }
  }

  /**
   * A queue item or scheduled retry of a workflow notification from the
   * released version, which names this method: sent as a delivery, which
   * retries on its own.
   * @internal Queue and schedule callback.
   */
  async _cfDeliverWorkflowNotification(
    payload: Parameters<typeof legacyWorkflowNotification>[0]
  ): Promise<void> {
    const { id, notification, resume } = legacyWorkflowNotification(payload);
    await sendDelivery(
      this.tasks,
      WORKFLOW_NOTIFICATION_SINK,
      id,
      notification,
      resume
    );
  }

  /** A carried submission's row goes, with the queue item that ran it. */
  async #dropReleasedSubmission(submissionId: string): Promise<void> {
    // The row stays: the release reads it after a rollback, and it is
    // told there how the submission ended (`#tellReleaseOfEnd`). Only the
    // item the release queued to run it goes: this version runs it.
    await this.dequeue(`submission:${submissionId}`);
  }

  /**
   * A submission carried from the release, still open here, that the
   * release ended during a rollback: it is not run. Its record becomes
   * what the release's row says.
   */
  async #endAsTheReleaseEnded(
    session: string,
    row: LegacySubmissionRow
  ): Promise<void> {
    await this.#dropOwnCopy(session, row.submission_id);
    let messages: unknown;
    try {
      messages = JSON.parse(row.messages_json);
    } catch {
      messages = undefined;
    }
    const metadata = legacySubmissionAppMetadata(row);
    await this.harness.importSubmission(session, {
      operationId: row.submission_id,
      state:
        row.status === "completed"
          ? "done"
          : row.status === "error"
            ? "failed"
            : "aborted",
      messages: Array.isArray(messages) ? (messages as UIMessage[]) : [],
      ...(row.idempotency_key !== null && {
        idempotencyKey: row.idempotency_key
      }),
      ...(Object.keys(metadata).length > 0 && { metadata }),
      createdAt: row.created_at,
      ...(row.started_at !== null && { startedAt: row.started_at }),
      ...(row.completed_at !== null && { settledAt: row.completed_at }),
      ...(row.status === "skipped"
        ? { reason: SKIPPED_BY_RESET }
        : row.error_message !== null && { reason: row.error_message }),
      ...(row.message_id != null && { messageId: row.message_id })
    });
    // What the release's turn of it had stashed for a recovery here has no
    // reader left: the release ended the submission, and its record is in.
    this.ctx.storage.kv.delete(
      RELEASED_SUBMISSION_STASH_PREFIX + row.submission_id
    );
  }

  /**
   * This version's own record of a submission goes, for the release's to
   * take its place. Stopping its run is not an end of the submission:
   * nothing is reported for it (no status hook, no event, no workflow
   * notice, nothing written to the release's row).
   */
  async #dropOwnCopy(session: string, submissionId: string): Promise<void> {
    this.#endedByRelease.add(submissionId);
    try {
      await this.harness.abort(session, submissionId, ENDED_BY_RELEASE);
      await this.harness.session().wait(submissionId);
    } finally {
      this.#endedByRelease.delete(submissionId);
    }
    await this.harness.deleteSubmission(session, submissionId);
  }

  /** Submissions being ended as the release ended them: not reported. */
  readonly #endedByRelease = new Set<string>();

  /** Whether the release's submissions table is there; asked once. */
  #releasedSubmissionsTable: boolean | undefined;

  /**
   * The release's row of a submission carried from it is told that this
   * version is running it now ({@link RELEASED_RUNNING_HERE}). A submission
   * made on this version has no row, and the statement changes nothing.
   */
  #tellReleaseOfStart(submissionId: string): void {
    const sql = this.ctx.storage.sql;
    this.#releasedSubmissionsTable ??= tableExists(sql, "cf_think_submissions");
    if (!this.#releasedSubmissionsTable) return;
    sql.exec(
      `UPDATE cf_think_submissions
       SET status = '${RELEASED_RUNNING_HERE}', request_id = NULL
       WHERE submission_id = ? AND status IN ('pending', 'running')`,
      submissionId
    );
  }

  /**
   * The release's row of a submission carried from it is told how the
   * submission ended here, in the release's own words, so after a rollback
   * the release does not run it again. A submission made on this version
   * has no row, and the statement changes nothing.
   */
  #tellReleaseOfEnd(inspection: ThinkSubmissionInspection): void {
    const sql = this.ctx.storage.sql;
    this.#releasedSubmissionsTable ??= tableExists(sql, "cf_think_submissions");
    if (!this.#releasedSubmissionsTable) return;
    // Ended without its recovery (cancelled while it waited): what the
    // release's turn had stashed for that recovery has no reader left.
    this.ctx.storage.kv.delete(
      RELEASED_SUBMISSION_STASH_PREFIX + inspection.submissionId
    );
    sql.exec(
      `UPDATE cf_think_submissions
       SET status = ?, error_message = ?, completed_at = ?,
           message_id = COALESCE(?, message_id),
           result_status = NULL, output_json = NULL
       WHERE submission_id = ?
         AND status IN ('pending', 'running', '${RELEASED_RUNNING_HERE}')`,
      inspection.status,
      inspection.error ?? null,
      inspection.completedAt ?? Date.now(),
      inspection.messageId ?? null,
      inspection.submissionId
    );
  }

  /** A deleted submission's row goes from the release's table too. */
  #forgetInRelease(submissionId: string): void {
    const sql = this.ctx.storage.sql;
    this.#releasedSubmissionsTable ??= tableExists(sql, "cf_think_submissions");
    // An object the release never ran on holds nothing of it.
    if (!this.#releasedSubmissionsTable) return;
    // What the release's turn of it had stashed goes with it.
    this.ctx.storage.kv.delete(RELEASED_SUBMISSION_STASH_PREFIX + submissionId);
    sql.exec(
      "DELETE FROM cf_think_submissions WHERE submission_id = ?",
      submissionId
    );
  }

  /**
   * The requests of the submissions a release left running: their ids
   * alone, not the rows' messages. None when no table.
   */
  #releasedRunningSubmissionRequests(): Set<string> | undefined {
    const sql = this.ctx.storage.sql;
    if (!tableExists(sql, "cf_think_submissions")) return undefined;
    return new Set(
      sql
        .exec<{ request_id: string }>(
          `SELECT request_id FROM cf_think_submissions
           WHERE status = 'running' AND request_id IS NOT NULL`
        )
        .toArray()
        .map((row) => row.request_id)
    );
  }

  /** The submissions a release kept, oldest first; none when no table. */
  #releasedSubmissionRows(): LegacySubmissionRow[] | undefined {
    const sql = this.ctx.storage.sql;
    if (!tableExists(sql, "cf_think_submissions")) return undefined;
    return sql
      .exec(
        "SELECT * FROM cf_think_submissions ORDER BY created_at ASC, submission_id ASC"
      )
      .toArray() as unknown as LegacySubmissionRow[];
  }

  #onStartDegradations: OnStartDegradation[] = [];

  /**
   * The onStart steps that failed on this wake and were skipped so the
   * agent could still come up, as in 0.24. Empty when the start was clean.
   */
  getOnStartDegradations(): ReadonlyArray<OnStartDegradation> {
    return [...this.#onStartDegradations];
  }

  /**
   * Run an onStart step whose failure must not stop the agent starting:
   * record it, report it, and go on, as 0.24 did. `true` when it ran.
   */
  async #bestEffortStartStep(
    step: OnStartDegradation["step"],
    fn: () => unknown,
    hint: string
  ): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (error) {
      // What a release left may not be carried yet: the next start tries.
      if (step === "durable-work-recovery") this._releaseCarryNotDone();
      this.#onStartDegradations.push({ step, error });
      console.error(
        `[Think] onStart step "${step}" failed; continuing with degraded state. ${hint}`,
        error
      );
      this._emit("chat:onstart:degraded", {
        step,
        error: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }

  // ── Overridable configuration ─────────────────────────────────────

  getModel(): ThinkModel {
    throw new Error(
      "Override getModel() to return a model id string (e.g. " +
        '"@cf/deepseek-ai/deepseek-v4.1-flash-1017" or "openai/gpt-5.5") or a LanguageModel.'
    );
  }

  getAIBinding(): Ai {
    const binding = (this.env as { AI?: Ai }).AI;
    if (!binding) {
      throw new Error(
        "Think's default model provider needs a Workers AI binding named " +
          '"AI". Add `"ai": { "binding": "AI" }` to wrangler.jsonc, override ' +
          "getAIBinding() to return your binding, or override getModel() to " +
          "return a LanguageModel."
      );
    }
    return binding;
  }

  getGateway(_model: string): GatewayOptions | undefined {
    return undefined;
  }

  /**
   * Resolve a model value into a concrete AI SDK `LanguageModel`, as on
   * Think: with no argument, the one `getModel()` returns.
   */
  resolveModel(model: ThinkModel = this.getModel()): LanguageModel {
    return this.#models.resolve(model);
  }

  getSystemPrompt(): string {
    return DEFAULT_SYSTEM_PROMPT;
  }

  getTools(): ToolSet {
    return {};
  }

  configureSession(
    session: ThinkSession
  ): ThinkSession | Promise<ThinkSession> {
    return session;
  }

  /**
   * Persist a JSON-serializable configuration for this agent, as in 0.24:
   * private to the server, kept across restarts.
   */
  configure<T = Record<string, unknown>>(config: T): void {
    this.#config.set("_think_config", JSON.stringify(config));
    this.#configCache = config;
  }

  /** The configuration stored by {@link configure}, or null, as in 0.24. */
  getConfig<T = Record<string, unknown>>(): T | null {
    if (this.#configCache !== null) return this.#configCache as T;
    const raw = this.#config.get("_think_config");
    if (raw === undefined) return null;
    this.#configCache = JSON.parse(raw);
    return this.#configCache as T;
  }

  /** The skill sources, as in 0.24: none unless overridden. */
  getSkills(): SkillSource[] | Promise<SkillSource[]> {
    return [];
  }

  /** A runner for `run_skill_script`, as in 0.24: none unless overridden. */
  getSkillScriptRunner(): SkillScriptRunner | null {
    return null;
  }

  /** Declare the prompt context blocks, as in 0.24. */
  configureContext(): ContextConfig[] | Promise<ContextConfig[]> {
    return [];
  }

  /** The root session's context blocks. Available once started. */
  protected get context(): Context {
    if (!this.#context) {
      throw new Error(
        "Context is not initialized yet; it is available after onStart()."
      );
    }
    return this.#context;
  }

  // Overrides an app may define, as on think@0.24.0: each returns the
  // released empty default.
  /**
   * Sandboxed extensions to load at start, in order, as in 0.24. Needs
   * `extensionLoader`.
   */
  getExtensions(): ExtensionConfig[] {
    return [];
  }
  getActions(): Record<string, Action> | Promise<Record<string, Action>> {
    return {};
  }

  /**
   * Authorize action permissions for the current turn, as in 0.24.
   * Returning `true` grants all of them; `grantedPermissions` limits the
   * default `authorizeAction` to that set.
   */
  authorizeTurn(
    _ctx: TurnContext
  ): ActionAuthorizationDecision | Promise<ActionAuthorizationDecision> {
    return true;
  }

  /**
   * Authorize a single action call, as in 0.24. The default enforces the
   * grant `authorizeTurn` returned for the turn.
   */
  authorizeAction(
    ctx: ActionAuthorizationContext
  ): ActionAuthorizationDecision | Promise<ActionAuthorizationDecision> {
    const turn = this.#actionTurn?.authorization ?? { allowed: true };
    if (!turn.allowed) return { allowed: false, reason: turn.reason };
    if (turn.grantedPermissions === undefined) return true;
    const granted = new Set(turn.grantedPermissions);
    const missing = ctx.requiredPermissions.filter(
      (permission) => !granted.has(permission)
    );
    if (missing.length === 0) return true;
    return {
      allowed: false,
      reason: `Missing required permission: ${missing.join(", ")}`
    };
  }

  /**
   * The running operation and what `authorizeTurn` granted it. Set before
   * its first model call, or, for a call approved after a restart, before
   * that call runs.
   */
  #actionTurn:
    | { operationId: string; authorization: NormalizedActionAuthorization }
    | undefined;

  async #authorizeTurn(
    operationId: string,
    context: () => Promise<TurnContext>
  ): Promise<void> {
    if (this.#actionTurn?.operationId === operationId) return;
    this.#replyAttachments.begin(operationId);
    this.#actionTurn = {
      operationId,
      authorization: normalizeActionAuthorization(
        await this.authorizeTurn(await context())
      )
    };
  }

  /**
   * As in 0.24: how long settled and pending action ledger rows are kept.
   * Deleting a row ends the idempotency guarantee for its key.
   */
  actionLedgerRetention: {
    settledMs: number | false;
    pendingMs: number | false;
    maxSweepRows: number;
  } = {
    settledMs: 30 * 24 * 60 * 60 * 1000,
    pendingMs: 90 * 24 * 60 * 60 * 1000,
    maxSweepRows: 500
  };

  async #sweepActionLedger(): Promise<void> {
    const now = Date.now();
    const retention = this.actionLedgerRetention;
    const swept = await sweepEffects(
      this.tasks,
      {
        settledBefore:
          retention.settledMs === false ? null : now - retention.settledMs,
        pendingBefore:
          retention.pendingMs === false ? null : now - retention.pendingMs,
        limit: Math.max(0, Math.floor(retention.maxSweepRows))
      },
      this.#effects.released
    );
    (
      this._emit as unknown as (
        type: string,
        payload: Record<string, unknown>
      ) => void
    ).call(this, "action:ledger:swept", { ...swept });
    const ttl = this.actionPendingApprovalTtlMs;
    const decisions =
      ttl === false
        ? 0
        : await sweepDecisions(
            this.tasks,
            now - ttl,
            500,
            this.#effects.released
          );
    if (decisions > 0) {
      (
        this._emit as unknown as (
          type: string,
          payload: Record<string, unknown>
        ) => void
      ).call(this, "action:pause:swept", { swept: decisions });
    }
  }

  /**
   * As in 0.24: how long a parked durable pause waits for its decision.
   * Older ones are dropped at start; `false` keeps them.
   */
  actionPendingApprovalTtlMs: number | false = 30 * 24 * 60 * 60 * 1000;

  /** As in 0.24: how long a stale claim of a keyed action is held. */
  actionLedgerPendingRetryLeaseMs: number | false = 5 * 60 * 1000;

  /** What the actions call on this agent. */
  readonly #actionToolHost: ActionToolHost = {
    agent: this,
    insideTurn: (run) => this.#insideTurn(run),
    env: () => this.env as Cloudflare.Env,
    requestId: () => this.#actionTurn?.operationId ?? "",
    // An approved call runs without asking again: the harness decides that
    // from its answered approval.
    isApproved: () => false,
    grantedPermissions: () =>
      this.#actionTurn?.authorization.grantedPermissions,
    authorizeAction: (ctx) => this.authorizeAction(ctx),
    recordApprovalDescriptor: (toolCallId, descriptor) =>
      this.#actionDescriptors.set(toolCallId, descriptor),
    // The stored call was a durable pause, approved before this run: the
    // kind it was asked as (its stored tool metadata: an action whose
    // approval is not an AI SDK approval gate), not what the action is now.
    ranAfterApproval: async (toolCallId) => {
      // Only the latest stored reply can hold the call this run answers: the
      // run continues it. One message is read, not the transcript, and a
      // call there counts only while it waits for this run (approved, no
      // output yet): a new call that reused an older call's id is not
      // stored yet, and the older call already has its output.
      const leaf = (await (await this.#rootHandle()).getLatestLeaf()) as
        | { role?: string; parts?: unknown[] }
        | null
        | undefined;
      if (leaf?.role !== "assistant") return false;
      return (leaf.parts ?? []).some((part) => {
        const record = part as {
          toolCallId?: unknown;
          state?: unknown;
          toolMetadata?: {
            cfThinkAction?: unknown;
            cfThinkActionApprovalConfigured?: unknown;
          };
          approval?: { approved?: unknown };
        };
        return (
          record.toolCallId === toolCallId &&
          record.state === "approval-responded" &&
          record.approval?.approved === true &&
          record.toolMetadata?.cfThinkAction === true &&
          record.toolMetadata.cfThinkActionApprovalConfigured === false
        );
      });
    },
    recordReplyAttachment: (requestId, attachment, actionName) => {
      const attachmentType = this.#replyAttachments.record(
        requestId,
        attachment
      );
      if (attachmentType === undefined) return;
      (
        this._emit as unknown as (
          type: string,
          payload: Record<string, unknown>
        ) => void
      ).call(this, "action:reply-attached", {
        action: actionName,
        attachmentType
      });
    },
    // As in 0.24: a durable-pause action parks into a decision run and the
    // turn goes on with the paused placeholder; approve or reject it later.
    parkDurablePause: async ({
      toolName,
      input,
      ctx,
      summary,
      permissions,
      risk
    }) => {
      const executionId = `actpause_${crypto.randomUUID()}`;
      const descriptor: ActionApprovalDescriptor = {
        requestId: ctx.requestId,
        toolCallId: ctx.toolCallId,
        action: toolName,
        summary,
        input,
        permissions,
        ...(risk !== undefined && { risk }),
        kind: "durable-pause"
      };
      this.#pausedDescriptors.set(executionId, descriptor);
      await parkDecision(this.tasks, {
        id: executionId,
        input: {
          kind: "action",
          action: toolName,
          toolCallId: ctx.toolCallId,
          requestId: ctx.requestId || null,
          input: input as TaskJson
        },
        descriptor: descriptor as unknown as TaskJson
      });
      (
        this._emit as unknown as (
          type: string,
          payload: Record<string, unknown>
        ) => void
      ).call(this, "action:pause:created", {
        action: toolName,
        executionId,
        toolCallId: ctx.toolCallId
      });
      return {
        status: "paused",
        executionId,
        action: toolName,
        message:
          "This action is awaiting human approval. Stop and wait for the " +
          "approval result before proceeding."
      };
    },
    runLedgered: (args) =>
      runLedgeredAction(
        {
          tasks: this.tasks,
          effects: this.#effects,
          pendingRetryLeaseMs: this.actionLedgerPendingRetryLeaseMs,
          emit: (event) =>
            (
              this._emit as unknown as (
                type: string,
                payload: Record<string, unknown>
              ) => void
            ).call(this, event.type, event.payload),
          attachments: {
            count: () => this.#replyAttachments.count(),
            truncate: (n) => this.#replyAttachments.truncate(n)
          }
        },
        args
      )
  };

  /**
   * Advisory reply attachments the latest turn's actions recorded through
   * `ctx.attachReply`, as in 0.24: with a `requestId`, only if they belong
   * to that turn.
   */
  replyAttachments(requestId?: string): ReplyAttachment[] {
    return this.#replyAttachments.list(requestId);
  }

  /**
   * Everything awaiting human approval: the action calls of the latest reply
   * that wait for a decision, each with its descriptor. Resolve one with
   * `approveExecution` or `rejectExecution`, by its `executionId`.
   */
  async pendingApprovals(executionId?: string): Promise<PendingApproval[]> {
    const actions = await this.getActions();
    if (this.#actionMetadata.size === 0) {
      // A fresh isolate: compile the actions once for their metadata.
      compileActionTools(actions, this.#actionToolHost, this.#actionMetadata);
    }
    const out: PendingApproval[] = [];
    // A released Think's parked durable-pause decisions, with the
    // descriptor it kept for each.
    for (const record of pendingDecisions(this.tasks)) {
      const id = decisionIdOf(record.runId);
      if (executionId !== undefined && id !== executionId) continue;
      const descriptor = record.metadata?.descriptor;
      if (descriptor === undefined) continue;
      out.push({
        executionId: id,
        source: "action",
        descriptor: descriptor as unknown as PendingApproval["descriptor"]
      });
    }
    for (const call of await this.harness.pendingApprovals(
      this.harness.session().id
    )) {
      if (executionId !== undefined && call.approvalId !== executionId) {
        continue;
      }
      const metadata = this.#actionMetadata.get(call.toolName);
      if (!metadata) {
        // No action of that name is offered now (it was removed, or a
        // fresh isolate never compiled it): the stored call still names
        // its action through the descriptor it was asked with, so it stays
        // listed and its approval is answered, as in 0.24.
        const stored = await this.#storedActionDescriptor(call.approvalId);
        if (stored) {
          out.push({
            executionId: call.approvalId,
            source: "action",
            descriptor: stored
          });
        }
        continue;
      }
      out.push({
        executionId: call.approvalId,
        source: "action",
        // After a restart the stored call still carries the descriptor it
        // was asked with, which names the request that asked.
        descriptor: this.#actionDescriptors.get(call.toolCallId) ??
          (await this.#storedActionDescriptor(call.approvalId)) ?? {
            requestId: "",
            toolCallId: call.toolCallId,
            action: metadata.actionName,
            summary: metadata.summary,
            input: call.input,
            // Computed again from the input, as when the call was asked.
            permissions:
              metadata.permissions !== undefined
                ? [...metadata.permissions]
                : await resolveActionPermissions(
                    Object.entries(actions).find(
                      ([key, action]) =>
                        (action.config.name ?? key) === call.toolName
                    )?.[1].config.permissions as
                      | ActionPermissionSpec<unknown>
                      | undefined,
                    call.input,
                    {
                      agent: this,
                      env: this.env as Cloudflare.Env,
                      requestId: "",
                      toolCallId: call.toolCallId,
                      messages: [],
                      signal: new AbortController().signal,
                      attachReply: () => {}
                    }
                  ),
            ...(metadata.risk !== undefined && { risk: metadata.risk }),
            kind: metadata.kind
          }
      });
    }
    // The execute tool's paused executions, one card each, as in 0.24:
    // named after the first call that waits, then enriched by the agent.
    const runtime = await this.#codemodeRuntime();
    if (runtime) {
      const pending = await runtime.pending(executionId);
      const messages = await this.harness.session().messages();
      for (const id of new Set(pending.map((call) => call.executionId))) {
        const group = pending.filter((call) => call.executionId === id);
        const first = group[0];
        let toolCallId = "";
        for (const message of messages) {
          const found = executionToolCallIn(message, id, false);
          if (found !== null) toolCallId = found;
        }
        const label = `${first.connector}.${first.method}`;
        out.push({
          executionId: id,
          source: "codemode",
          descriptor: {
            action: label,
            summary: label,
            input: first.args,
            permissions: [],
            kind: "durable-pause",
            ...this.describePausedExecution(group, {
              requestId: "",
              toolCallId
            }),
            // The card's identity is not the agent's to change.
            requestId: "",
            toolCallId
          }
        });
      }
    }
    return out;
  }

  /**
   * Enrich the approval descriptor shown for a paused `execute` execution.
   * The default is derived from the first pending call as
   * `connector.method` with its args as the input; return a summary, the
   * permissions it consumes or a risk level to merge over it. Not called
   * for durable-pause actions, which carry their own descriptor.
   */
  describePausedExecution(
    _pending: PendingAction[],
    _ctx: { requestId: string; toolCallId: string }
  ): Partial<ActionApprovalDescriptor> | undefined {
    return undefined;
  }

  /** Publish a durable pause's decision (`action:pause:approved` / `rejected`). */
  #emitPauseDecided(
    type: "action:pause:approved" | "action:pause:rejected",
    action: string,
    executionId: string
  ): void {
    (
      this._emit as unknown as (
        type: string,
        payload: Record<string, unknown>
      ) => void
    ).call(this, type, { action, executionId });
  }

  /**
   * A released decision's verdict arrived: run the approved action (or
   * build the rejection), write its outcome into the paused tool call the
   * released reply holds, where the caller reads it.
   */
  async #onReleasedDecisionSettled(
    runId: string,
    /** The turn that just ended and so no longer writes its reply. */
    ended?: string
  ): Promise<void> {
    const input = this.tasks.inputOf<{
      kind: string;
      action: string;
      toolCallId: string;
      input: unknown;
    }>(runId);
    const record = this.tasks.peek(runId);
    if (!input || !record) return;
    if (input.kind === "codemode") {
      // An execution its runtime decided: only the outcome is written.
      const decided = this.tasks.inputOf<{
        executionId: string;
        verdict: DecisionVerdict;
        output: unknown;
      }>(runId);
      if (decided) {
        await this.#applyExecutionOutcome(
          decided.executionId,
          decided.output,
          decided.verdict
        );
      }
      this.tasks.deleteRun(runId);
      return;
    }
    if (input.kind !== "action") return;
    const executionId = decisionIdOf(runId);
    const verdict = (record.result ?? {}) as DecisionVerdict;
    // Counted, and synced, before anything runs, as in 0.24: a try that
    // ends the isolate still counts, and the third gives up.
    const tries = Number(record.metadata?.tries ?? 0) + 1;
    this.tasks.updateMetadata(runId, (metadata) => ({ ...metadata, tries }));
    await this.ctx.storage.sync();
    if (tries > MAX_DECISION_TRIES + 1) {
      console.error(`[Think] Decision "${runId}" was given up on`);
      this.tasks.deleteRun(runId);
      return;
    }
    let output: unknown;
    const kept = record.metadata?.outcome as { output?: unknown } | undefined;
    if (kept !== undefined) {
      // The action already ran and its outcome was kept: a reset before
      // the transcript write does not run it again, as in 0.24.
      output = kept.output;
    } else if (tries > MAX_DECISION_TRIES) {
      output = {
        status: "error",
        executionId,
        action: input.action,
        error: `The approved action did not finish in ${MAX_DECISION_TRIES} tries.`
      };
    } else if (verdict.approved) {
      // The approved call runs; it does not park again. A claim a reset
      // left behind defers the decision until the lease lets it run.
      const host = this.#actionToolHost;
      const tools = compileActionTools(
        await this.getActions(),
        {
          ...host,
          parkDurablePause: undefined,
          // As in 0.24: the approval is the authority now, so the call is
          // not authorized again, and it runs with the request that parked
          // it.
          requestId: () =>
            (input as { requestId?: string | null }).requestId ?? "",
          authorizeAction: () => true,
          // It ran because a human approved it: no reply attachment, as on
          // Think, whatever turn is current.
          ranAfterApproval: async () => true,
          runLedgered: (args) =>
            host.runLedgered({
              ...args,
              onReclaimableInDoubt: () => DEFER_DECISION
            } as typeof args)
        },
        new Map()
      );
      const tool = tools[input.action] as
        | { execute?: (input: unknown, options: unknown) => unknown }
        | undefined;
      try {
        output = tool?.execute
          ? await tool.execute(input.input, {
              toolCallId: input.toolCallId,
              messages: []
            })
          : {
              status: "error",
              executionId,
              action: input.action,
              error: removedActionError(input.action)
            };
      } catch (error) {
        output = prepareActionOutputForModel(actionErrorEnvelope(error));
      }
      if (output === DEFER_DECISION) {
        // Its claim is still held by an attempt a reset cut off: give the
        // try back and report again later, as in 0.24.
        this.tasks.updateMetadata(runId, (metadata) => ({
          ...metadata,
          tries: tries - 1
        }));
        throw new Error(`Decision "${runId}" waits for its action's claim`);
      }
      output = capErrorEnvelope(output);
      // As in 0.24: said once the approved call has run (not for an action
      // that is no longer registered, whose approval ran nothing).
      if (tool?.execute) {
        this.#emitPauseDecided(
          "action:pause:approved",
          input.action,
          executionId
        );
      }
    } else {
      output = {
        status: "rejected",
        executionId,
        action: input.action,
        reason: verdict.reason ?? "Rejected by user"
      };
      this.#emitPauseDecided(
        "action:pause:rejected",
        input.action,
        executionId
      );
    }
    // For the `approveExecution` / `rejectExecution` call that settled the
    // decision in this isolate: it returns the outcome, as 0.24 did, also
    // when the released reply holds no paused part to write it to.
    if (record.metadata?.awaitingParking === undefined) {
      this.#releasedOutcomes.set(runId, output);
    }
    if (kept === undefined) {
      // Kept, and synced, before the transcript write. (An action run
      // through the ledger is also claimed there, so a reset while it ran
      // replays its record.)
      this.tasks.updateMetadata(runId, (metadata) => ({
        ...metadata,
        outcome: { output: output as TaskJson }
      }));
      await this.ctx.storage.sync();
    }
    // The write's record, kept on the run before the transcript write: a
    // report a reset replays after the write finds it, never another call
    // that reused the provider's tool-call id.
    const receipt = {
      written: record.metadata?.written as
        | { messageId: string; continues: boolean }
        | undefined,
      keep: async (written: { messageId: string; continues: boolean }) => {
        this.tasks.updateMetadata(runId, (metadata) => ({
          ...metadata,
          written: written as unknown as TaskJson
        }));
        await this.ctx.storage.sync();
      }
    };
    // The reply that parked it may still be being written (approved during
    // its turn): the report ends here without blocking (an alarm may be
    // driving it, and that turn's own wake must not wait behind it). The
    // parking turn's end reports it again; a reset replays it on start.
    // A turn still writing the reply that holds (or will hold) the call
    // would store its own copy of that reply over the outcome: the parking
    // turn mid-stream, or the turn a reset left recovering it. The report
    // waits for that turn's end (recorded on the run, synced), unless it is
    // the turn that just ended.
    const inFlight = await this.harness.session().inFlight();
    if (inFlight && inFlight.operationId !== ended) {
      const stored = await this.harness.session().messages();
      const latest = stored.at(-1);
      const pausedThere =
        latest !== undefined &&
        executionToolCallIn(latest, executionId, true) !== null;
      const pausedAnywhere = stored.some(
        (message) =>
          executionToolCallIn(message, executionId, true) !== null ||
          resolvesExecution(message, executionId)
      );
      if (pausedThere || !pausedAnywhere) {
        this.tasks.updateMetadata(runId, (metadata) => ({
          ...metadata,
          tries: tries - 1,
          awaitingParking: inFlight.operationId
        }));
        await this.ctx.storage.sync();
        return;
      }
    }
    this.#pausedDescriptors.delete(executionId);
    // Written over the paused output, the reply's waiting text dropped, and
    // the turn continued unless the verdict or a later message says not to.
    await this.#applyExecutionOutcome(executionId, output, verdict, receipt);
    this.tasks.deleteRun(runId);
  }

  /**
   * Write each durable pause a release had resolved but not written (its
   * completed decision run keeps `resolvedPause`) into the paused call of
   * the transcript, once: the action is not run again. The run goes after.
   */
  async #writeReleasedResolvedPauses(): Promise<void> {
    const records = this.tasks.peekList({
      definition: DECISION_TASK,
      status: ["completed"],
      order: "oldest"
    });
    if (records.length === 0) return;
    const handle = await this.#rootHandle();
    for (const record of records) {
      const pause = record.metadata?.resolvedPause as
        | { toolCallId: string; executionId: string; output: unknown }
        | undefined;
      if (!pause) continue;
      // The paused call is the one whose output names this execution (a
      // provider may reuse a tool-call id across replies), newest first; it
      // takes the outcome, and the text that described the wait goes, as on
      // Think.
      const messages = await this.harness.session().messages();
      for (let at = messages.length - 1; at >= 0; at--) {
        const message = messages[at];
        const toolCallId = executionToolCallIn(
          message,
          pause.executionId,
          true
        );
        if (toolCallId === null) continue;
        const parts = message.parts.map((part) =>
          "toolCallId" in part && part.toolCallId === toolCallId
            ? ({
                ...part,
                state: "output-available",
                output: pause.output
              } as UIMessage["parts"][number])
            : part
        );
        await handle.updateMessage({
          ...message,
          parts: dropGenerationAfterToolCall(parts, toolCallId)
        } as never);
        break;
      }
      this.tasks.deleteRun(record.runId);
    }
    await this.#refresh();
  }

  /**
   * The descriptor of each durable pause this isolate parked, until it is
   * decided: the stored paused call carries it as `approvalDescriptor`, as
   * in 0.24, beside the output the model reads.
   */
  readonly #pausedDescriptors = new Map<string, ActionApprovalDescriptor>();

  /**
   * The descriptor of a paused `execute` execution, as in 0.24: named
   * after its first waiting call, enriched by the agent, with the request
   * that asked. Built once for each pause, when its reply is first stored.
   */
  #describePausedExecute(
    executionId: string,
    toolCallId: string,
    pending: unknown,
    requestId = this.#actionTurn?.operationId ?? ""
  ): ActionApprovalDescriptor | undefined {
    const group = Array.isArray(pending) ? (pending as PendingAction[]) : [];
    const first = group[0];
    if (!first) return undefined;
    const label = `${first.connector}.${first.method}`;
    const descriptor: ActionApprovalDescriptor = {
      action: label,
      summary: label,
      input: first.args,
      permissions: [],
      kind: "durable-pause",
      ...this.describePausedExecution(group, { requestId, toolCallId }),
      // The card's identity is not the agent's to change.
      requestId,
      toolCallId
    };
    this.#pausedDescriptors.set(executionId, descriptor);
    return descriptor;
  }

  /** A reply with each paused call this isolate parked described. */
  #withPausedDescriptors(message: UIMessage): UIMessage {
    if (
      !message.parts.some(
        (part) =>
          (
            (part as { output?: unknown }).output as
              | { status?: unknown }
              | null
              | undefined
          )?.status === "paused"
      )
    ) {
      return message;
    }
    let changed = false;
    const parts = message.parts.map((part) => {
      const output = (part as { output?: unknown }).output as
        | { status?: unknown; executionId?: unknown }
        | null
        | undefined;
      // A part stored with its descriptor keeps it: the request that asked
      // stays the one named, whichever turn stores the reply again.
      if ((part as { approvalDescriptor?: unknown }).approvalDescriptor) {
        return part;
      }
      const descriptor =
        output?.status === "paused" && typeof output.executionId === "string"
          ? (this.#pausedDescriptors.get(output.executionId) ??
            (this.tasks.peek(decisionRunId(output.executionId))?.metadata
              ?.descriptor as ActionApprovalDescriptor | undefined) ??
            this.#describePausedExecute(
              output.executionId,
              (part as { toolCallId?: string }).toolCallId ?? "",
              (output as { pending?: unknown }).pending
            ))
          : undefined;
      if (!descriptor) return part;
      changed = true;
      return {
        ...part,
        approvalDescriptor: descriptor
      } as unknown as typeof part;
    });
    return changed ? { ...message, parts } : message;
  }

  /**
   * Decision reports, one after another: each reads the transcript and
   * writes its call, so two for one reply never write from stale copies.
   */
  #decisions: Promise<void> = Promise.resolve();

  #decisionReport(runId: string): Promise<void> {
    const next = this.#decisions.then(() =>
      this.#onReleasedDecisionSettled(runId)
    );
    this.#decisions = next.catch(() => {});
    return next;
  }

  /**
   * Report again the decisions that waited for a turn's reply to be stored
   * (`operationId`), or, with none, those whose parking turn is no longer
   * in flight (at start, after a reset).
   */
  #reportAwaitingDecisions(operationId?: string): void {
    const runIds = this.tasks
      .peekList({
        definition: DECISION_TASK,
        status: ["completed"],
        order: "oldest"
      })
      .filter((record) => {
        const awaiting = record.metadata?.awaitingParking;
        return (
          typeof awaiting === "string" &&
          (operationId === undefined || awaiting === operationId)
        );
      })
      .map((record) => record.runId);
    if (runIds.length === 0) return;
    // All of them are written before any continues the reply: a
    // continuation stores its own copy of the reply it extends.
    const batch = this.#decisions.then(async () => {
      this.#heldContinuations = [];
      try {
        for (const runId of runIds) {
          try {
            await this.#onReleasedDecisionSettled(runId, operationId);
          } catch (error) {
            console.error(`[Think] Decision "${runId}" was not written`, error);
          }
        }
      } finally {
        const held = this.#heldContinuations;
        this.#heldContinuations = undefined;
        // One continuation: the last decision's, by its stable id.
        await held.at(-1)?.();
      }
    });
    this.#decisions = batch.catch(() => {});
  }

  /** While a batch is written, the continuations it owes, in order. */
  #heldContinuations: Array<() => Promise<unknown>> | undefined;

  /** A released decision's outcome, until its decide call reads it. */
  readonly #releasedOutcomes = new Map<string, unknown>();

  /** Decide a released Think's parked durable-pause. */
  async #decideReleased(
    executionId: string,
    approved: boolean,
    reason?: string,
    autoContinue?: boolean
  ): Promise<unknown> {
    const runId = decisionRunId(executionId);
    if (!isPendingDecision(this.tasks.peek(runId))) {
      return {
        status: "error",
        executionId,
        error: `Execution "${executionId}" is no longer pending — it was approved or rejected elsewhere.`
      };
    }
    const toolCallId = this.tasks.inputOf<{ toolCallId?: string }>(
      runId
    )?.toolCallId;
    // Decided in 0.24.0's own row too, in the same write: after a rollback
    // it does not offer the approval again.
    this.#effects.released?.approvalDecided(executionId);
    await this.tasks.settle(runId, {
      approved,
      ...(reason !== undefined && { reason }),
      ...(autoContinue !== undefined && { autoContinue })
    });
    if (this.#releasedOutcomes.has(runId)) {
      const output = this.#releasedOutcomes.get(runId);
      this.#releasedOutcomes.delete(runId);
      return output;
    }
    // The outcome, read where it was written: the decided tool call.
    for (const message of await this.harness.session().messages()) {
      const part = message.parts.find(
        (candidate) =>
          "toolCallId" in candidate && candidate.toolCallId === toolCallId
      ) as { state?: string; output?: unknown } | undefined;
      if (!part) continue;
      if (
        (part.output as { status?: unknown } | undefined)?.status === "paused"
      ) {
        // Recorded, and run once the action can (as in 0.24).
        return {
          status: "error",
          executionId,
          error:
            "The decision was recorded; its outcome is written when the " +
            "action can run."
        };
      }
      return part.state === "output-available" ? part.output : undefined;
    }
    return undefined;
  }

  /**
   * Set by `createExecuteTool(this)`: the codemode runtime whose paused
   * executions `pendingExecutions`, `approveExecution` and `rejectExecution`
   * reach, as in 0.24.
   */
  codemode?: CodemodeRuntimeHandle;

  /** The codemode runtime, building the tools once to find it. */
  async #codemodeRuntime(): Promise<CodemodeRuntimeHandle | undefined> {
    if (!this.codemode) {
      try {
        await this.getTools();
      } catch {
        // getTools may need a turn's context; without it there is no
        // runtime to resolve.
      }
    }
    return this.codemode;
  }

  /**
   * The actions awaiting approval across the execute tool's paused
   * executions, with their full args, as in 0.24.
   */
  async pendingExecutions(executionId?: string): Promise<PendingAction[]> {
    const runtime = await this.#codemodeRuntime();
    return runtime ? runtime.pending(executionId) : [];
  }

  /**
   * Decide a paused execution of the execute tool. Its runtime holds the
   * pending call and runs the decision itself; the outcome is recorded as a
   * decision run that completes at once, so the transcript write survives a
   * reset and the runtime is not asked twice.
   */
  async #decideExecution(
    executionId: string,
    verdict: DecisionVerdict
  ): Promise<unknown> {
    // A later pause of this execution is described afresh.
    this.#pausedDescriptors.delete(executionId);
    const runtime = await this.#codemodeRuntime();
    if (!runtime) {
      return {
        status: "error",
        executionId,
        error: `Execution "${executionId}" is no longer pending — it was approved or rejected elsewhere.`
      };
    }
    const pending = await runtime.pending(executionId);
    let output: unknown;
    if (verdict.approved) {
      output = truncatePausedExecutionOutput(
        await runtime.approve({ executionId })
      );
    } else {
      if (pending.length === 0) {
        return {
          status: "error",
          executionId,
          error: `Execution "${executionId}" is no longer pending.`
        };
      }
      // False: the call was resolved between the read above and here.
      const terminated = await runtime.reject({
        executionId,
        seq: pending[0].seq
      });
      if (!terminated) {
        return {
          status: "error",
          executionId,
          error: `Execution "${executionId}" is no longer pending — it was approved or rejected elsewhere.`
        };
      }
      output = {
        status: "rejected",
        executionId,
        reason: verdict.reason ?? "Rejected by user"
      };
    }
    if (pending.length === 0) {
      // Nothing was pending (expired, settled, unknown): the runtime's
      // answer still corrects a stale card, and nothing is recorded.
      await this.#applyExecutionOutcome(executionId, output, verdict);
      return output;
    }
    try {
      await this.tasks.run(
        DECISION_TASK,
        {
          kind: "codemode",
          executionId,
          verdict: verdict as unknown as TaskJson,
          output: output as TaskJson
        } satisfies DecisionInput,
        {
          runId: decisionRunId(`codemode_${crypto.randomUUID()}`),
          start: "now"
        }
      );
    } catch (error) {
      // Too large to record: the runtime has decided, so the outcome is
      // written now; only its safety across a reset is lost.
      console.error(
        `[Think] The outcome of "${executionId}" was not recorded`,
        error
      );
      await this.#applyExecutionOutcome(executionId, output, verdict);
    }
    return output;
  }

  /**
   * Write a decided execution's outcome over the paused output of its tool
   * call, drop what the reply said while it waited, and continue the turn
   * so the model reads the outcome, unless the verdict says not to, the
   * execution paused again, or the conversation has moved on past the
   * reply that paused.
   */
  async #applyExecutionOutcome(
    executionId: string,
    output: unknown,
    verdict: DecisionVerdict,
    /**
     * A durable record of the write, for a report a reset may replay: it
     * is kept before the transcript is written, and names the reply and
     * whether a continuation is owed. A replay that finds no paused call
     * but this record knows the outcome was written.
     */
    receipt?: {
      readonly written?: { messageId: string; continues: boolean };
      keep(written: { messageId: string; continues: boolean }): Promise<void>;
    }
  ): Promise<void> {
    const handle = await this.#rootHandle();
    const messages = await this.harness.session().messages();
    // A continuation has a stable id per execution, so a replayed report
    // never starts a second one.
    const continueOnce = async () => {
      const go = async () => {
        // As in 0.24: the continuation starts through a queue item with
        // one id. An approval that arrives before the item has run
        // replaces it, so one model call reads both outcomes; one that
        // arrives while its continuation runs queues the next.
        await this.queue(
          DECISION_CONTINUATION_CALLBACK,
          { executionId, ...(pausedIn !== undefined && { pausedIn }) },
          { id: DECISION_CONTINUATION_QUEUE_ID }
        );
      };
      if (this.#heldContinuations) this.#heldContinuations.push(go);
      else await go();
    };
    let written = false;
    /** The reply that holds the paused call. */
    let pausedIn: string | undefined;
    for (let at = messages.length - 1; at >= 0 && !written; at--) {
      const message = messages[at];
      const toolCallId = executionToolCallIn(message, executionId, true);
      if (toolCallId === null) continue;
      pausedIn = message.id;
      const repaused =
        (output as { status?: unknown } | null)?.status === "paused";
      // The calls that wait now, with their whole arguments (the output's
      // copy is cut short for the model), as `pendingApprovals()` reads
      // them.
      const waiting = repaused
        ? await (await this.#codemodeRuntime())?.pending(executionId)
        : undefined;
      // The call names the execution it resolves: written in the same
      // update as the outcome, so a replayed report knows it was written.
      const withOutcome = message.parts.map((part) => {
        if (!("toolCallId" in part) || part.toolCallId !== toolCallId) {
          return part;
        }
        // One that paused again waits on another call: its card describes
        // that call, for the request that asked the first time.
        const asked = (
          part as { approvalDescriptor?: ActionApprovalDescriptor }
        ).approvalDescriptor;
        const described =
          repaused && asked
            ? this.#describePausedExecute(
                executionId,
                toolCallId,
                waiting?.length
                  ? waiting
                  : (output as { pending?: unknown }).pending,
                asked.requestId
              )
            : undefined;
        return {
          ...part,
          output,
          ...(described && { approvalDescriptor: described }),
          [RESOLVED_EXECUTION_FIELD]: executionId
        } as unknown as UIMessage["parts"][number];
      });
      // One that paused again still waits, as the text after it says.
      const parts = repaused
        ? withOutcome
        : withoutTrailingStepStart(
            dropGenerationAfterToolCall(withOutcome, toolCallId)
          );
      // Decided before the receipt: a report a reset replays after the
      // write makes the same choice. As think@0.24.0: the reply continues
      // after each approval, whatever it already ends in (a later step may
      // have parked another call and said so).
      await receipt?.keep({
        messageId: message.id,
        continues: !repaused && verdict.autoContinue !== false
      });
      await handle.updateMessage({ ...message, parts } as never);
      written = true;
      await this.#refresh();
      if (repaused) return;
    }
    // A replay after the write: the call names this execution, and the
    // receipt says whether a continuation was owed. A receipt alone is no
    // proof: the write may not have happened.
    if (
      !written &&
      messages.some((message) => resolvesExecution(message, executionId))
    ) {
      if (receipt?.written?.continues) {
        // The reply the receipt names held the call: a later reply is
        // still left as it is.
        pausedIn = receipt.written.messageId;
        await continueOnce();
      }
      return;
    }
    // Already resolved in place (from another tab): nothing more to do.
    if (
      !written &&
      messages.some(
        (message) => executionToolCallIn(message, executionId, false) !== null
      )
    ) {
      return;
    }
    if (!written) {
      // Its tool call is gone (compacted away): the outcome is kept as a
      // note the model reads, as in 0.24.
      let summary: string;
      try {
        summary = JSON.stringify(output)?.slice(0, 4_000) ?? String(output);
      } catch {
        summary = String(output);
      }
      await this.appendMessageToHistory({
        id: `${EXECUTION_OUTCOME_MESSAGE_PREFIX}${executionId}-${crypto.randomUUID()}`,
        role: "system",
        parts: [
          {
            type: "text",
            text:
              // As in 0.24: the source the execution's id names.
              `[${executionId.startsWith("actpause_") ? "durable action" : "execute tool"}] The paused execution "${executionId}" was ` +
              `resolved, but its tool call is no longer in the transcript ` +
              `(it may have been compacted). Outcome: ${summary}`
          }
        ]
      } as UIMessage);
    }
    if (verdict.autoContinue === false) return;
    // Also when later messages follow the reply that paused: as
    // think@0.24.0, the model is asked again with the outcome.
    await continueOnce();
  }

  /**
   * The descriptor the waiting call with this approval id was asked with:
   * only that call, still waiting, so an earlier call that reused the id is
   * never read.
   */
  async #storedActionDescriptor(
    approvalId: string
  ): Promise<PendingApproval["descriptor"] | undefined> {
    const messages = await this.harness.session().messages();
    for (let at = messages.length - 1; at >= 0; at--) {
      for (const part of messages[at].parts) {
        const record = part as {
          state?: unknown;
          approval?: { id?: unknown; descriptor?: { action?: unknown } };
        };
        if (
          record.state === "approval-requested" &&
          record.approval?.id === approvalId &&
          typeof record.approval.descriptor?.action === "string"
        ) {
          return record.approval
            .descriptor as unknown as PendingApproval["descriptor"];
        }
      }
    }
    return undefined;
  }

  /** The pending approvals that are action calls (not paused executions). */
  async #pendingActionApprovals(
    executionId: string
  ): Promise<PendingApproval[]> {
    return (await this.pendingApprovals(executionId)).filter(
      (approval) => approval.source === "action"
    );
  }

  /** Approve a pending action call; the turn continues and runs it. */
  async approveExecution(executionId: string): Promise<unknown> {
    if (executionId.startsWith("actpause_")) {
      return this.#decideReleased(executionId, true);
    }
    if ((await this.#pendingActionApprovals(executionId)).length === 0) {
      return this.#decideExecution(executionId, { approved: true });
    }
    return this.#decide(executionId, true);
  }

  /**
   * Reject a pending action call; the turn continues with the refusal, or
   * waits for a later turn with `{ autoContinue: false }`.
   */
  async rejectExecution(
    executionId: string,
    reason?: string,
    options?: RejectExecutionOptions
  ): Promise<unknown> {
    if (executionId.startsWith("actpause_")) {
      return this.#decideReleased(
        executionId,
        false,
        reason,
        options?.autoContinue
      );
    }
    if ((await this.#pendingActionApprovals(executionId)).length === 0) {
      return this.#decideExecution(executionId, {
        approved: false,
        ...(reason !== undefined && { reason }),
        ...(options?.autoContinue !== undefined && {
          autoContinue: options.autoContinue
        })
      });
    }
    return this.#decide(executionId, false, reason, options?.autoContinue);
  }

  async #decide(
    executionId: string,
    approved: boolean,
    reason?: string,
    autoContinue?: boolean
  ): Promise<unknown> {
    const [pending] = await this.#pendingActionApprovals(executionId);
    if (!pending) {
      return {
        status: "error",
        executionId,
        error: `Execution "${executionId}" is no longer pending — it was approved or rejected elsewhere.`
      };
    }
    const session = this.harness.session();
    // As in 0.24: an approval for an action the app no longer offers runs
    // nothing. The call is refused, so the approval is consumed, and the
    // caller is told why.
    const action = pending.descriptor.action;
    // Every action offered now, gated or not: one whose gate was taken off
    // but whose name stays is still the app's action.
    const offered = compileActionTools(
      await this.getActions(),
      this.#actionToolHost,
      new Map()
    );
    const removed = approved && !Object.hasOwn(offered, action);
    const removedError = removedActionError(action);
    const receipt = await session.submit(
      removed
        ? {
            type: "approval",
            approvalId: executionId,
            approved: false,
            reason: removedError
          }
        : {
            type: "approval",
            approvalId: executionId,
            approved,
            ...(reason !== undefined && { reason })
          },
      removed
        ? { autoContinue: false }
        : autoContinue === undefined
          ? {}
          : { autoContinue }
    );
    // Recorded, so the call is never listed again. A decision stopped
    // before this point leaves the call pending with its descriptor.
    this.#actionDescriptors.delete(pending.descriptor.toolCallId);
    const result = await session.wait(receipt.operationId);
    await this.#refresh();
    // A decision the harness did not apply leaves the call waiting: that
    // alone is an error. A follow-up reply that failed after the action
    // ran is not.
    if ((await this.pendingApprovals(executionId)).length > 0) {
      return {
        status: "error",
        executionId,
        error:
          result.status === "done"
            ? "not applied"
            : (result.reason ?? result.status)
      };
    }
    if (removed)
      return { status: "error", executionId, action, error: removedError };
    // As in 0.24: the action's outcome, or the rejection. Read from the
    // call's final state, not from this decision: when two decisions race,
    // the one the harness applied is what happened.
    const toolCallId = pending.descriptor.toolCallId;
    let final:
      | {
          state?: unknown;
          output?: unknown;
          errorText?: unknown;
          approval?: { reason?: unknown };
        }
      | undefined;
    for (const message of this.messages) {
      for (const part of message.parts) {
        if ("toolCallId" in part && part.toolCallId === toolCallId) {
          final = part as typeof final;
        }
      }
    }
    if (final?.state === "output-denied") {
      return {
        status: "rejected",
        executionId,
        // The reason the applied rejection carries, whichever caller sent
        // it.
        reason:
          (typeof final.approval?.reason === "string"
            ? final.approval.reason
            : undefined) ?? "Rejected by user"
      };
    }
    if (final?.state === "output-available") return final.output;
    if (final?.state === "output-error") {
      return { status: "error", executionId, error: final.errorText };
    }
    return {
      status: "error",
      executionId,
      error:
        "The decision was recorded; its outcome is written when the " +
        "action can run."
    };
  }
  getMessengers(): ThinkMessengers {
    return {};
  }

  /**
   * Run each tool's `execute` with the connection of the tab whose turn
   * calls it, as 0.24 ran a turn inside its tab's connection: the
   * operation the call runs inside names the tab (`chat.origin` in its
   * run's metadata, a tool answer's continuation included). A tab that has
   * gone, or a turn no tab sent, gives none.
   */
  #withTurnConnection(tools: ToolSet): ToolSet {
    const wrapped: ToolSet = {};
    for (const [name, tool] of Object.entries(tools)) {
      const execute = tool.execute;
      // Exactly what `execute` returns, an async iterable included, so a
      // streaming tool's preliminary outputs still stream: the connection
      // is found without an await.
      wrapped[name] = execute
        ? ({
            ...tool,
            execute: (input: unknown, options: never) => {
              const connection = this.#turnConnectionNow();
              if (!connection) return execute(input, options);
              const store = {
                agent: this,
                connection,
                request: undefined,
                email: undefined
              };
              const result = agentContext.run(store, () =>
                execute(input, options)
              );
              // A generator's body runs as it is read: each step inside
              // the connection too, a promised one's included.
              const inside = (value: unknown) =>
                isAsyncIterable(value)
                  ? stepsInside(value, (step) => agentContext.run(store, step))
                  : value;
              return result instanceof Promise
                ? result.then(inside)
                : inside(result);
            }
          } as ToolSet[string])
        : tool;
    }
    return wrapped;
  }

  /** The open connection of the tab whose turn the caller runs inside. */
  #turnConnectionNow(): Connection | undefined {
    const origin = this.harness.originOf(this.harness.session().id);
    return origin === undefined ? undefined : this.getConnection(origin);
  }

  /** Run `run` with the connection of the tab whose turn calls it, if any. */
  async #insideTurn<T>(run: () => Promise<T>): Promise<T> {
    const connection = this.#turnConnectionNow();
    if (!connection) return run();
    return agentContext.run(
      { agent: this, connection, request: undefined, email: undefined },
      run
    );
  }

  /** The surface `bindActiveDeliverySurface()` bound, while it is bound. */
  #boundSurface: MessengerDeliverySurface | undefined;

  /**
   * Bind a messenger reply's delivery surface, as 0.24 did, so a
   * `deliverNotice` while it is bound posts there. Returns the restore
   * function; nested binds restore in order. Called by
   * `deliverMessengerReply`.
   */
  bindActiveDeliverySurface(surface: MessengerDeliverySurface): () => void {
    const previous = this.#boundSurface;
    this.#boundSurface = surface;
    return () => {
      this.#boundSurface = previous;
    };
  }

  /**
   * Post a notice outside a turn, as 0.24 did: to the web transcript
   * (`"web"`, the default) as an assistant message that starts no turn, or
   * to a messenger's `thread`.
   */
  async deliverNotice(
    text: string | { markdown: string },
    options?: DeliverNoticeOptions
  ): Promise<void> {
    // As in 0.24: the active turn's channel and thread, unless given. A
    // messenger turn's thread while it runs, or while its response hook
    // does; outside a turn, `web`.
    const running = this.#running?.requestId;
    const active =
      (running !== undefined
        ? this.#messengerContexts.get(running)
        : undefined) ?? this.#respondingContext;
    const channelId =
      options?.channel ??
      this.activeChannel?.channelId ??
      active?.messengerId ??
      "web";
    const thread =
      options?.thread ??
      (active?.messengerId === channelId ? active.thread.id : undefined);
    const given = thread !== undefined ? { ...options, thread } : options;
    await deliverChannelNotice(text, given, {
      channelId,
      registry: this.#channels,
      surface: async () =>
        this.#boundSurface ??
        (this.#messengers?.noticeSurface(channelId, thread) as never),
      addMessages: (messages) => this.addMessages(messages),
      emit: (event) => {
        const emit = this._emit as unknown as (
          type: string,
          payload: Record<string, unknown>
        ) => void;
        emit.call(this, event.type, event.payload);
      }
    });
  }
  /**
   * Return the channels for this agent, as in 0.24: the implicit `web`
   * channel and each messenger are always present; these add surfaces and
   * per-channel policy (instructions, a narrower tool set, `maxTurns`).
   */
  configureChannels(): ThinkChannels | Promise<ThinkChannels> {
    return {};
  }
  getScheduledTasks(): ThinkScheduledTasks | Promise<ThinkScheduledTasks> {
    return {};
  }

  getDefaultTimezone(): string | undefined | Promise<string | undefined> {
    return undefined;
  }

  /** Reconcile code-declared scheduled tasks, as 0.24 did. */
  internal_reconcileScheduledTasks(): Promise<void> {
    return reconcileScheduledTasks({
      scheduler: this.scheduler,
      selfPath: this.selfPath,
      tasks: () => this.getScheduledTasks(),
      timezone: () => this.getDefaultTimezone(),
      submit: (messages, options) => this.submitMessages(messages, options)
    });
  }

  // ── Lifecycle hooks ───────────────────────────────────────────────

  beforeTurn(
    _ctx: TurnContext
  ): TurnConfig | void | Promise<TurnConfig | void> {}

  beforeToolCall(
    _ctx: ToolCallContext
  ): ToolCallDecision | void | Promise<ToolCallDecision | void> {}

  afterToolCall(_ctx: ToolCallResultContext): void | Promise<void> {}

  /** An operation's trigger and signal: a submission unless set first. */
  /** The turns that reached a model call, with what `chat:turn:finish` repeats. */
  readonly #turnEvents = new Map<
    string,
    {
      trigger: TurnTrigger;
      continuation: boolean;
      generation: number;
      startedAt: number;
    }
  >();

  /**
   * As in 0.24: `chat:turn:start` when a turn starts its work (here its
   * first model call), with the clear count it started under.
   */
  #turnStarted(
    operationId: string,
    trigger: TurnTrigger,
    continuation: boolean
  ): void {
    const meta = {
      trigger,
      continuation,
      generation: this.#clears,
      startedAt: Date.now()
    };
    this.#turnEvents.set(operationId, meta);
    this._emit("chat:turn:start", {
      requestId: operationId,
      trigger,
      admission: "queue",
      continuation,
      generation: meta.generation
    });
  }

  /** As in 0.24: `chat:turn:finish` for a turn that started. */
  #turnFinished(
    operationId: string,
    status: "completed" | "aborted" | "error"
  ): void {
    const meta = this.#turnEvents.get(operationId);
    if (!meta) return;
    this.#turnEvents.delete(operationId);
    this._emit("chat:turn:finish", {
      requestId: operationId,
      trigger: meta.trigger,
      admission: "queue",
      continuation: meta.continuation,
      generation: meta.generation,
      status,
      durationMs: Date.now() - meta.startedAt
    });
  }

  /**
   * As in 0.24: a turn that waits for its own reply cannot be asked for
   * from inside this agent's running turn, which it would wait behind.
   */
  #assertNotInsideTurn(trigger: TurnTrigger): void {
    if (this.harness.insideOperation(this.harness.session().id) === undefined)
      return;
    throw new Error(
      `Think turn admission (${trigger}) cannot be called from inside an active turn; use runTurn({ mode: "submit" }) or addMessages() instead, and do not waitForSubmission() on it from inside the turn`
    );
  }

  /**
   * The operations that answer the history with a new reply and no message
   * of their own (continueLastTurn, an empty saveMessages): as in 0.24, a
   * continuation, though the harness writes a new assistant message.
   */
  readonly #newReplies = new Set<string>();

  #isContinuation(turn: { operationId: string; continuation: boolean }) {
    return turn.continuation || this.#newReplies.has(turn.operationId);
  }

  /**
   * `ThinkSession.chat()` for a new reply with no message of its own: the
   * reply's chunks to `callbacks` as they stream, then its end.
   */
  async #streamReply(
    operationId: string,
    callbacks: ThinkStreamCallback
  ): Promise<void> {
    const session = this.harness.session();
    let delivered = Promise.resolve();
    const deliver = (fn: () => void | Promise<void>) => {
      delivered = delivered.then(fn).catch((error: unknown) => {
        console.error("[Think] chat callback failed", error);
      });
    };
    // As for a turn with a new message: the caller hears the reply is
    // done after its last chunk and before the turn-end hook runs, and its
    // `onDone` is not waited for there.
    let doneSent = false;
    let finished: Promise<void> = Promise.resolve();
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "chunk" && event.operationId === operationId) {
        deliver(() => callbacks.onEvent(JSON.stringify(event.chunk)));
      }
      if (event.type === "interrupted" && event.operationId === operationId) {
        deliver(() => callbacks.onInterrupted?.());
      }
      if (
        event.type === "operation" &&
        event.status.operationId === operationId &&
        event.status.status === "done" &&
        !doneSent
      ) {
        doneSent = true;
        deliver(() => {
          finished = Promise.resolve()
            .then(() => callbacks.onDone())
            .catch((error: unknown) => {
              console.error("[Think] chat callback failed", error);
            });
        });
      }
    });
    this.harness.trackChatDelivery(session.id, operationId, () => delivered);
    try {
      const receipt = await this.#replyAgain(operationId);
      deliver(() => callbacks.onStart?.({ operationId: receipt.operationId }));
      const result = await session.wait(receipt.operationId);
      unsubscribe();
      await delivered;
      await finished;
      if (result.status === "done") {
        if (!doneSent) await callbacks.onDone();
      } else await callbacks.onError(saidOf(result) ?? "unanswered");
    } finally {
      unsubscribe();
      this.harness.trackChatDelivery(session.id, operationId, undefined);
    }
  }

  /**
   * Ask the harness for a new reply over the history as it stands. Only a
   * continuation (`continueLastTurn`) waits while the reply waits on a
   * client; a new turn with no new message asks the model, as in 0.24.
   */
  #replyAgain(
    operationId: string,
    continuation = false,
    body?: Record<string, unknown>
  ) {
    this.#newReplies.add(operationId);
    return this.harness.enqueue(
      this.harness.session().id,
      continuation ? { kind: "reply", continuation: true } : { kind: "reply" },
      // Kept with the operation, so a turn restored after a restart is
      // still told it continues.
      {
        operationId,
        metadata: { [NEW_REPLY_KEY]: true },
        ...(body !== undefined && { body })
      }
    );
  }

  /**
   * Whether a turn this isolate did not start is a new reply, from its
   * record: one read, made only for a turn that could be one (not marked a
   * continuation, answering a history that ends with a reply).
   */
  async #restoreNewReply(turn: ThinkTurnContext): Promise<void> {
    const { operationId } = turn;
    if (
      turn.continuation ||
      this.#newReplies.has(operationId) ||
      this.#turns.has(operationId) ||
      turn.messages.at(-1)?.role !== "assistant"
    ) {
      return;
    }
    const inspection = await this.harness.inspection(
      this.harness.session().id,
      operationId
    );
    if (inspection?.metadata?.[NEW_REPLY_KEY] === true) {
      this.#newReplies.add(operationId);
    }
  }

  /** A new operation id for a turn a method call asks for (`programmatic`). */
  #programmaticTurn(): string {
    const operationId = crypto.randomUUID();
    this.#turns.set(operationId, { trigger: "programmatic" });
    return operationId;
  }

  /**
   * What admitted the turn, as 0.24 named it. Decided here, once per
   * model call, and kept: `beforeTurn`'s context, `activeTurn`, the turn's
   * events and its trace read the same value.
   */
  #turnOf(turn: {
    readonly operationId: string;
    readonly origin?: ThinkTurnContext["origin"];
  }): { readonly trigger: TurnTrigger } {
    const { operationId, origin } = turn;
    const known = this.#turns.get(operationId);
    let trigger: TurnTrigger;
    if (origin !== undefined && origin.attempt > 1) {
      // A turn that runs again after a reset or a stall is its recovery:
      // it continues what the cut-off attempt left, or answers again.
      trigger =
        origin.mode === "continue" ? "recovery-continue" : "recovery-retry";
    } else if (known) {
      // Named by what started it here: a method call, an agent tool.
      return known;
    } else if (
      origin?.trigger === "tool-answer" ||
      operationId.startsWith(DECISION_CONTINUE_PREFIX)
    ) {
      trigger = "auto-continuation";
    } else if (origin?.web || this.#webRequests.has(operationId)) {
      trigger = "ws-chat";
    } else {
      trigger = "submission";
    }
    const identity = { trigger };
    this.#turns.set(operationId, identity);
    return identity;
  }

  /** End the operation's open step, if any, from `message`. */
  async #endStep(operationId: string, message: UIMessage): Promise<void> {
    const open = this.#openSteps.get(operationId);
    if (!open) return;
    this.#openSteps.delete(operationId);
    await this.#stepEnded(open, message);
  }

  /** Tell the extensions and `onStepEnd` that a step ended. */
  async #stepEnded(step: OpenStep, message: UIMessage): Promise<void> {
    const result = stepResultOf(message, step.segment);
    await this.#extensionHooks.stepFinish({
      stepNumber: step.step,
      finishReason: step.finishReason ?? "unknown",
      ...(step.usage && { usage: step.usage }),
      ...result
      // SAFETY: the fields a step snapshot reads are all here.
    } as unknown as StepContext);
    const record =
      typeof step.record === "object" && step.record !== null
        ? (step.record as {
            readonly sources?: unknown;
            readonly files?: unknown;
            readonly reasoning?: unknown;
          })
        : undefined;
    await this.onStepEnd({
      // The AI SDK's step record (sources, files, provider metadata, the
      // response), under what the reply holds for the step: its tool
      // results are in the reply, since the harness runs the tools.
      response: { messages: [] },
      ...(typeof step.record === "object" && step.record),
      // The record's own getters, which a spread does not copy.
      ...(record && {
        sources: record.sources,
        files: record.files,
        reasoning: record.reasoning
      }),
      ...result,
      finishReason: step.finishReason,
      ...(step.usage && { usage: step.usage }),
      message,
      stepNumber: step.step,
      requestId: step.operationId
    } as unknown as StepContext);
  }

  /** Before each model call, as the AI SDK's `prepareStep` in Think. */
  beforeStep(
    _ctx: PrepareStepContext
  ): StepConfig | void | Promise<StepConfig | void> {}

  /** After each step, as in 0.24. */
  onStepEnd(ctx: StepContext): void | Promise<void> {
    return this.onStepFinish(ctx);
  }

  /** @deprecated Prefer `onStepEnd`, as in 0.24. */
  onStepFinish(_ctx: StepContext): void | Promise<void> {}

  onChunk(_ctx: ChunkContext): void | Promise<void> {}

  onChatResponse(_result: ChatResponseResult): void | Promise<void> {}

  onChatError(error: unknown, _ctx?: ChatErrorContext): unknown {
    return error;
  }

  classifyChatError(
    _error: unknown,
    _ctx?: ChatErrorContext
  ): ChatErrorClassification | void {}

  // ── Messages ──────────────────────────────────────────────────────

  /**
   * Result of the most recent refresh when `hydrationByteBudget` applies.
   * `truncated` means `this.messages` is a recent window of a larger
   * stored transcript.
   */
  protected get _lastHydration(): HydrationResult | null {
    return this.#transcript.lastHydration;
  }

  get messages(): UIMessage[] {
    return this.#transcript.messages;
  }

  /** The channel of the running turn, if it resolved to one. */
  get activeChannel(): ChannelContext | undefined {
    const turn = this.#turnChannel;
    return turn && turn.operationId === this.activeTurn?.requestId
      ? turn.context
      : undefined;
  }

  /** The channel the last turn ran on, for a continuation, as in 0.24. */
  #lastTurnChannel: string | undefined;
  /**
   * Continue the latest reply, as in 0.24: on `channel` when one is given,
   * otherwise on the channel the last turn ran on.
   */
  async #continue(
    channel: string | undefined,
    body?: Record<string, unknown>,
    trigger: TurnTrigger = "programmatic"
  ) {
    const operationId = this.#programmaticTurn();
    if (trigger !== "programmatic") this.#turns.set(operationId, { trigger });
    if (channel !== undefined) this.#explicitChannels.set(operationId, channel);
    try {
      // As in 0.24: a new assistant message, not an append.
      return await this.#replyAgain(operationId, true, body);
    } catch (error) {
      this.#explicitChannels.delete(operationId);
      // The turn never started: what it was to run under goes with it.
      this.#turns.delete(operationId);
      throw error;
    }
  }

  /** Continuations given their own channel, until they start. */
  #explicitChannels = new Map<string, string>();
  /** Operations a browser's chat request started: they run on `web`. */
  #webRequests = new Set<string>();

  /**
   * The ids of the replies each open tab request sent with its list, until
   * the request settles. In memory: after a reset the list is reconciled
   * without them.
   */
  #repliesSent = new Map<string, ReadonlySet<string>>();
  /** The channel registry, read at start (none on a sub-agent). */
  #channels: Map<string, NormalizedChannelDefinition> | undefined;
  /** The running operation's channel, resolved at its first model call. */
  #turnChannel:
    | {
        operationId: string;
        /** The channel asked for, registered or not. */
        channelId: string | undefined;
        context: ChannelContext | undefined;
        definition: NormalizedChannelDefinition | undefined;
      }
    | undefined;

  /**
   * The server-supplied metadata stamped on the turn's user message, as on
   * Think: read from the latest user message, so a recovered or continued
   * turn reads the same value.
   */
  get activeTurnMetadata(): Record<string, unknown> | undefined {
    return turnMetadataFromMessages(this.messages);
  }

  /** The turn running now, if any. */
  get activeTurn(): ActiveTurn | undefined {
    // As in 0.24: work a turn started belongs to that turn (the chat
    // module's context around its reply), so work it left running doesn't
    // see a later turn that runs when it does.
    const running =
      runningChatTurn() === undefined ||
      this.harness.insideOperation(this.harness.session().id) ===
        this.#running?.requestId
        ? this.#running
        : undefined;
    if (!running) return undefined;
    // The turn's channel, once it is resolved, as in 0.24.
    const channel =
      this.#turnChannel?.operationId === running.requestId
        ? this.#turnChannel.channelId
        : undefined;
    return channel === undefined ? running : { ...running, channel };
  }

  /** Durable conversation history, as in 0.24: the harness's Sessions. */
  get sessions(): Sessions {
    return this.#agentToolDeps().sessions;
  }

  /** The durable chunk log replies stream to, as in 0.24. */
  get streams(): Streams {
    return this.#agentToolDeps().streams;
  }

  /** The running operations whose model has streamed; dropped at their end. */
  #streamed = new Set<string>();
  /** Whether each running operation continues a reply; dropped at its end. */
  #continued = new Map<string, boolean>();
  #running:
    | { requestId: string; trigger: TurnTrigger; continuation: boolean }
    | undefined;

  /**
   * Hand out an RPC stub to this agent's Workspace, as in 0.24.
   * `getWorkspace(stub)` from `@cloudflare/computer` calls it to reach the
   * Workspace from another Worker or Durable Object. Only a Workspace this
   * agent owns can hand out a stub.
   */
  async __getWorkspaceStub(): Promise<WorkspaceStub> {
    await this.__unsafe_ensureInitialized();
    const workspace = this.workspace;
    if (!isLocalWorkspace(workspace)) {
      throw new Error(
        "[Think] This agent's workspace belongs to another Durable Object, " +
          "so it cannot hand out a Workspace stub."
      );
    }
    await workspace.ready();
    return workspace.stub();
  }

  /**
   * Resolved at the next run's end or transcript change, for
   * {@link waitUntilStable}: a client's answer applied with no continuation
   * changes the transcript and ends no run.
   */
  readonly #stableWaiters: Array<() => void> = [];

  #wakeStableWaiters(): void {
    for (const wake of this.#stableWaiters.splice(0)) wake();
  }

  /**
   * Controls how overlapping user submit requests behave while another
   * chat turn is already active or queued, as in 0.24.
   *
   * @default "queue"
   */
  messageConcurrency: MessageConcurrency = "queue";

  /** How a tab's request joins the lane, as `messageConcurrency` says. */
  #arrival(): ChatArrival {
    const concurrency = this.messageConcurrency;
    if (typeof concurrency !== "object") return concurrency;
    // A missing or invalid window falls back to Think's default.
    const { debounceMs } = concurrency;
    return {
      debounceMs:
        typeof debounceMs === "number" &&
        Number.isFinite(debounceMs) &&
        debounceMs >= 0
          ? debounceMs
          : 750
    };
  }

  async getMessages(): Promise<UIMessage[]> {
    return this.harness.session().messages();
  }

  /** Re-read the transcript and return it, as in 0.24. */
  protected async syncMessagesFromStorage(): Promise<UIMessage[]> {
    await this.#sync();
    return this.#transcript.messages.slice();
  }

  /** Add messages to the conversation and run a turn over it. */
  async saveMessages(
    messages:
      | UIMessage[]
      | ((current: UIMessage[]) => UIMessage[] | Promise<UIMessage[]>),
    options?: SaveMessagesOptions
  ): Promise<SaveMessagesResult> {
    this.#assertNotInsideTurn("programmatic");
    // As in 0.24: a turn stopped before it starts builds and stores nothing.
    const cut = await this.#cutOffByStop(options?.signal);
    if (cut) return cutOffBeforeStart(cut);
    await this.#refresh();
    const resolved =
      typeof messages === "function" ? await messages(this.messages) : messages;
    const session = this.harness.session();
    // As in 0.24: a message the conversation already holds is left as it
    // is stored (the harness drops it when it places the turn, asking
    // storage, not the window `this.messages` may be), and nothing new to
    // store still runs a new reply over the history as it stands.
    const receipt =
      resolved.length === 0
        ? await this.#replyAgain(this.#programmaticTurn())
        : await session.submit(resolved, {
            operationId: this.#programmaticTurn()
          });
    const result = await this.#waitForTurn(
      receipt.operationId,
      options?.signal
    );
    // As in 0.24: with nothing stored and nothing given there is nothing
    // to send, and the call fails in Think's words, not the harness's.
    if (result.status === "error" && result.error === "not_found") {
      throw new Error(NO_MESSAGES_TO_SEND);
    }
    return result;
  }

  async clearMessages(): Promise<void> {
    this.#actionDescriptors.clear();
    this.#pausedDescriptors.clear();
    this.#clearing++;
    this.#clears++;
    // As in 0.24, a turn started before the clear but not yet submitted is
    // cut off by it: it counts as a stop, so that turn is skipped as cleared.
    this.#stops++;
    this.#lastStop = "cleared";
    // The chat's request context (the tab's last body and client tools)
    // outlives a clear, as in 0.24: a turn the server starts afterwards
    // still runs with it.
    const requestContext = await (
      await this.#rootHandle()
    ).internal_config(CHAT_REQUEST_CONTEXT_KEY);
    const resetting = this.harness.session().reset();
    this.#stopping = resetting.catch(() => {});
    try {
      // A decision's continuation still queued answers the chat as it was.
      await this.dequeue(DECISION_CONTINUATION_QUEUE_ID);
      await resetting;
      if (requestContext !== null) {
        await (
          await this.#rootHandle()
        ).internal_setConfig(CHAT_REQUEST_CONTEXT_KEY, requestContext);
      }
    } finally {
      this.#clearing--;
    }
    await this.#refresh();
  }

  /** Clears so far, and the count each running operation started under. */
  #clears = 0;
  #clearsAtStart = new Map<string, number>();
  /** Clears in progress: a turn they stop ends cleared, not stopped. */
  #clearing = 0;
  /**
   * The operations a `chat()` call waits on, and whether a clear stopped
   * each. Only those are tracked; each entry goes when its call returns.
   */
  #chatClears = new Map<string, boolean>();

  protected async continueLastTurn(
    body?: Record<string, unknown>,
    options?: SaveMessagesOptions & { trigger?: TurnTrigger; channel?: string }
  ): Promise<SaveMessagesResult> {
    // As in 0.24: the turn runs under the trigger the caller names.
    const trigger = options?.trigger ?? "programmatic";
    this.#assertNotInsideTurn(trigger);
    // As in 0.24: with no assistant message to continue, nothing runs.
    await this.#refresh();
    if (this.#transcript.messages.at(-1)?.role !== "assistant") {
      return {
        requestId: "",
        status: "skipped",
        reason: "nothing-to-continue"
      };
    }
    const cut = await this.#cutOffByStop(options?.signal);
    if (cut) return cutOffBeforeStart(cut);
    const receipt = await this.#continue(options?.channel, body, trigger);
    const result = await this.#waitForTurn(
      receipt.operationId,
      options?.signal
    );
    // While the reply still waits on a client (a client tool's call, an
    // approval) there is nothing to continue: the client's answer continues
    // it, and the waiting call is left as it is. think@0.24.0 called the
    // model again here and ended the waiting call as an error.
    return result.status === "error" && result.error === "awaiting_client"
      ? { requestId: "", status: "skipped", reason: "awaiting-client" }
      : result;
  }

  /**
   * Wait for a programmatic turn to end. The caller's signal stops it as a
   * stop from a tab would, so the turn ends `aborted`.
   */
  async #waitForTurn(
    operationId: string,
    signal: AbortSignal | undefined
  ): Promise<SaveMessagesResult> {
    const session = this.harness.session();
    const stop = () => this.#stopForCaller(operationId);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      if (signal?.aborted) stop();
      const result = await session.wait(operationId);
      await this.#refresh();
      return saveResult(result);
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  /** Add messages to the conversation without running a turn. */
  async addMessages(
    messages:
      | UIMessage[]
      | ((current: UIMessage[]) => UIMessage[] | Promise<UIMessage[]>),
    options?: AddMessagesOptions
  ): Promise<void> {
    await this.#refresh();
    const resolved =
      typeof messages === "function" ? await messages(this.messages) : messages;
    const handle = await this.#rootHandle();
    // As in 0.24: an unknown explicit parent fails here; the session would
    // attach the message to the root instead.
    if (
      typeof options?.parentId === "string" &&
      !(await handle.getMessage(options.parentId))
    ) {
      throw new Error(
        `addMessages: parentId "${options.parentId}" does not exist in this session`
      );
    }
    let parentId = options?.parentId;
    for (const message of resolved) {
      const stored = message as unknown as SessionMessage;
      if (options?.mode === "upsert") {
        await handle.upsertMessage(stored, { parentId });
      } else {
        await handle.appendMessage(stored, { parentId });
      }
      parentId = message.id;
    }
    await this.#refresh();
  }

  /**
   * Each running turn's tool calls by id, so `onChunk` can name a call's
   * tool and input on its result, as the AI SDK's stream parts do.
   */
  readonly #toolCalls = new Map<
    string,
    Map<string, { toolName: string; input: unknown }>
  >();

  /**
   * A call the transcript holds already, as one approved before its turn
   * runs it: its tool and input.
   */
  #storedCall(
    toolCallId: string
  ): { toolName: string; input: unknown } | undefined {
    for (let i = this.#transcript.messages.length - 1; i >= 0; i--) {
      for (const part of this.#transcript.messages[i].parts) {
        if (isToolUIPart(part) && part.toolCallId === toolCallId) {
          return { toolName: getToolName(part), input: part.input };
        }
      }
    }
    return undefined;
  }

  /**
   * A stream part to the extensions' `onChunk` and the subclass's, as
   * 0.24 gave both the same part.
   */
  #dispatchChunk(part: unknown): void {
    const typed = part as { type?: string; id?: string };
    // An extension's snapshot names a tool input's call by `toolCallId`.
    const forExtensions =
      (typed.type === "tool-input-start" ||
        typed.type === "tool-input-delta") &&
      typed.id !== undefined
        ? { ...typed, toolCallId: typed.id }
        : part;
    // In order, one after another, as 0.24 awaited each chunk's hooks.
    this.#chunkHooks = this.#chunkHooks
      .then(() =>
        this.#extensionHooks.chunk({
          chunk: forExtensions
        } as unknown as ChunkContext)
      )
      .catch((error: unknown) =>
        console.error("[Think] An extension's onChunk failed", error)
      );
    void this.onChunk({ chunk: part } as unknown as ChunkContext);
  }

  #callsOf(operationId: string) {
    let calls = this.#toolCalls.get(operationId);
    if (!calls) this.#toolCalls.set(operationId, (calls = new Map()));
    return calls;
  }

  /** The extensions' `onChunk` calls, chained so they run in order. */
  #chunkHooks: Promise<void> = Promise.resolve();

  /** The running turn's own `maxSteps`, from its `beforeTurn`. */
  #turnMaxSteps: number | undefined;

  /**
   * The running operation's workflow prompt, when it asked for structured
   * output: the turn offers `think_final_answer` with its schema, and the
   * call's input is the output the workflow is told.
   */
  #finalAnswer:
    | {
        readonly operationId: string;
        readonly schema: unknown;
        name: string;
        output?: { readonly value: unknown };
      }
    | undefined;

  /** Whether `call` is the running workflow turn's final-answer tool. */
  #isFinalAnswer(call: {
    readonly operationId: string;
    readonly toolName: string;
  }): boolean {
    const final = this.#finalAnswer;
    return (
      final?.operationId === call.operationId && final.name === call.toolName
    );
  }

  /** On a workflow turn, add the final-answer tool to the turn's tools. */
  #addFinalAnswer(tools: {
    has(name: string): boolean;
    set(name: string, tool: Tool): void;
  }): void {
    const final = this.#finalAnswer;
    if (!final) return;
    // As in 0.24: when another tool has the name, it gets a suffixed one.
    let name = THINK_FINAL_ANSWER_TOOL_NAME;
    for (let suffix = 1; tools.has(name); suffix++) {
      name = `${THINK_FINAL_ANSWER_TOOL_NAME}_${suffix}`;
    }
    final.name = name;
    tools.set(
      name,
      tool({
        description:
          "Provide your final answer. The arguments MUST match the required " +
          "schema. Calling this tool ends the task — call it exactly once " +
          "when you have everything you need.",
        inputSchema: jsonSchema(final.schema as never),
        execute: async (input: unknown) => {
          final.output = { value: input };
          // The answer ends the turn: no model call after it.
          this.#turnMaxSteps = 0;
          return "Final answer recorded.";
        }
      })
    );
  }

  /** The extensions' `beforeTurn` changes, kept for the operation. */
  #extensionTurn:
    | { readonly operationId: string; readonly changes: TurnConfig }
    | undefined;

  /** What a sandboxed extension can reach on this agent, as in 0.24. */
  readonly #hostApi = createThinkHostApi({
    workspace: () => this.workspace,
    context: () => this.context,
    messages: () => this.#transcript.messages,
    // Not a submission: a tool calling this during a turn would wait on
    // its own turn. One appended from `beforeTurn` comes before the reply,
    // as in 0.24: the harness attaches the reply to it.
    appendMessage: (message) => this.appendMessageToHistory(message)
  });

  /**
   * Run one host operation for a sandboxed extension, as in 0.24.
   * `HostBridgeLoopback` calls this after it checks the extension's
   * permissions.
   *
   * @internal
   */
  async _cfHostBridge<K extends ThinkHostOperation>(
    operation: K,
    args: Parameters<ThinkHostApi[K]>
  ): Promise<Awaited<ReturnType<ThinkHostApi[K]>>> {
    await this.__unsafe_ensureInitialized();
    return await callThinkHostApi(this.#hostApi, operation, args);
  }

  /** The harness's own repair of the part being repaired now. */
  #harnessRepair:
    | {
        readonly repaired: UIMessage["parts"][number];
        readonly clientToolNames: ReadonlySet<string>;
      }
    | undefined;

  /**
   * Repair a single interrupted tool call: a tool part with no settled
   * result, left behind when a stream was cut off. Returns the part that
   * takes its place in the transcript, as in 0.24. A call the
   * conversation moved past (an approval never given, an approved call no
   * turn ran, a client's call never answered) is told to the model in
   * Think's words. For a server tool an interruption cut off, the default
   * is the harness's repair: a call to a tool safe to run again stays as
   * it was, any other becomes an errored result.
   */
  protected repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number] {
    const repair = this.#harnessRepair;
    const record = part as { state?: unknown; type?: unknown };
    const name =
      typeof record.type === "string" && record.type.startsWith("tool-")
        ? record.type.slice("tool-".length)
        : undefined;
    const movedPast =
      record.state === "approval-responded" ||
      record.state === "approval-requested" ||
      (record.state === "input-available" &&
        name !== undefined &&
        repair?.clientToolNames.has(name) === true);
    return repair && !movedPast
      ? repair.repaired
      : interruptedToolPartAsError(
          part,
          repair ? { clientToolNames: repair.clientToolNames } : {}
        );
  }

  protected async appendMessageToHistory(
    message: UIMessage,
    parentId?: string | null
  ): Promise<UIMessage> {
    await (
      await this.#rootHandle()
    ).appendMessage(message as unknown as SessionMessage, {
      parentId
    });
    await this.#refresh();
    return message;
  }

  /** Update a stored message, and the message view with it, as in 0.24. */
  protected async updateMessageInHistory(
    message: UIMessage
  ): Promise<UIMessage> {
    await (
      await this.#rootHandle()
    ).updateMessage(message as unknown as SessionMessage);
    await this.#refresh();
    return message;
  }

  /**
   * The running messenger turn's context, as in 0.24; outside one, the
   * latest message's.
   */
  getMessengerContext(): MessengerContext | undefined {
    const running = this.#running?.requestId;
    const active =
      running !== undefined ? this.#messengerContexts.get(running) : undefined;
    if (active) return active;
    // While `onChatResponse` runs, its turn's, from its user message.
    if (this.#respondingContext) return this.#respondingContext;
    return messengerOf(this.messages.at(-1));
  }

  /** The messenger context of the turn whose `onChatResponse` runs. */
  #respondingContext: MessengerContext | undefined;

  /**
   * A message's messenger context, trusted only when the server stamped its
   * messenger's channel on it (a client's write cannot set the channel).
   */
  #trustedMessengerOf(
    message: UIMessage | undefined
  ): MessengerContext | undefined {
    const context = messengerOf(message);
    const channel = message ? channelFromMessages([message]) : undefined;
    return context && channel === context.messengerId ? context : undefined;
  }

  /** Each turn's messenger context, kept for its response hook. */
  #responseContexts = new Map<string, MessengerContext>();
  /** Operations whose turn ran in this isolate, until their end hook. */
  #ranHere = new Set<string>();

  /** The latest user message's trusted messenger context, as stored. */
  async #storedMessengerContext(
    replyId: string | undefined
  ): Promise<MessengerContext | undefined> {
    // The turn's own user message: the nearest one on the stored path that
    // ends at its reply (the hydrated window, or the active branch, may not
    // hold it), read newest first so only the rows up to it are loaded.
    // With no reply stored, the latest user message.
    if (replyId !== undefined) {
      const handle = await this.#rootHandle();
      let stored = false;
      for await (const message of handle.history({
        leafId: replyId,
        newestFirst: true
      })) {
        stored = true;
        if (message.role === "user") {
          return this.#trustedMessengerOf(message as unknown as UIMessage);
        }
      }
      if (stored) return undefined;
    }
    await this.#refresh();
    const user = [...this.#transcript.messages]
      .reverse()
      .find((message) => message.role === "user");
    return this.#trustedMessengerOf(user);
  }

  /**
   * Run a turn for a messenger event, as in 0.24: the context is kept on
   * the user message, and the turn runs on the messenger's channel.
   */
  async chatWithMessengerContext(
    userMessage: string | UIMessage,
    callback: StreamCallback,
    context: MessengerContext,
    options?: ChatOptions
  ): Promise<void> {
    const messages = toInput(userMessage).map((message) =>
      message.role === "user"
        ? {
            ...message,
            metadata: {
              ...(message.metadata as Record<string, unknown> | undefined),
              messenger: context
            }
          }
        : message
    );
    // A messenger posts the rest of a reply that was cut itself: it goes
    // on hearing the reply after `onInterrupted`.
    this.#followsInterrupted.add(callback);
    await this.chat(messages, callback, {
      ...options,
      channel: context.messengerId
    });
  }

  /** Callbacks that go on receiving a reply after `onInterrupted`. */
  #followsInterrupted = new WeakSet<StreamCallback>();

  /** Each running operation's messenger context; dropped at its end. */
  #messengerContexts = new Map<string, MessengerContext>();

  /**
   * The tools a client answers, as in 0.24: those the last turn had that
   * the server does not run (the client's own, and the app's declared with
   * no `execute`). Read once per isolate, since `hasPendingInteraction()`
   * is polled; stored, so the answer is there after a restart.
   */
  #unexecutedTools: string[] | undefined;
  /** Whether a `think_config` row holds the list; read once per isolate. */
  #unexecutedToolsStored: boolean | undefined;

  /** Store which of a turn's tools the server does not run, as 0.24 did. */
  #recordUnexecutedTools(tools: ToolSet): void {
    const names = unexecutedToolNames(tools);
    this.#unexecutedTools = names;
    // An empty list with no row stored says nothing a reader does not
    // already assume, so it costs no write; an unchanged one is skipped by
    // the store.
    this.#unexecutedToolsStored ??=
      this.#config.get("unexecutedTools") !== undefined;
    if (names.length === 0 && !this.#unexecutedToolsStored) return;
    this.#config.set("unexecutedTools", JSON.stringify(names));
    this.#unexecutedToolsStored = true;
  }

  /**
   * The list, read once per isolate. Before the first turn on this version
   * there is no record, so read `getTools()`, where an app declares a tool
   * without `execute`, as 0.24 did.
   */
  #unexecutedToolNames(): string[] {
    if (this.#unexecutedTools) return this.#unexecutedTools;
    const stored = this.#config.get("unexecutedTools");
    if (stored !== undefined) {
      try {
        const parsed: unknown = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          this.#unexecutedTools = parsed.filter(
            (name): name is string => typeof name === "string"
          );
          return this.#unexecutedTools;
        }
      } catch {
        // Fall through to the app's tools.
      }
    }
    try {
      this.#unexecutedTools = unexecutedToolNames(this.getTools());
    } catch {
      // `getTools()` can need turn-time context: without it, nothing is
      // known to be a client's.
      this.#unexecutedTools = [];
    }
    return this.#unexecutedTools;
  }

  /**
   * Each running operation's tool calls that have streamed and not had a
   * result yet, by call id: what Think's in-flight accumulator holds before
   * the reply is stored. Dropped at the operation's end.
   */
  readonly #liveCalls = new Map<
    string,
    Map<string, { toolName: string; approval: boolean }>
  >();

  /** Track a streamed tool call until its result streams too. */
  #noteLiveCall(operationId: string, chunk: UIMessageChunk): void {
    const calls = (): Map<string, { toolName: string; approval: boolean }> => {
      let held = this.#liveCalls.get(operationId);
      if (!held) {
        held = new Map();
        this.#liveCalls.set(operationId, held);
      }
      return held;
    };
    switch (chunk.type) {
      case "tool-input-available":
        calls().set(chunk.toolCallId, {
          toolName: chunk.toolName,
          approval: false
        });
        return;
      case "tool-approval-request": {
        const call = this.#liveCalls.get(operationId)?.get(chunk.toolCallId);
        if (call) call.approval = true;
        return;
      }
      case "tool-output-available":
      case "tool-output-error":
      case "tool-output-denied":
        this.#liveCalls.get(operationId)?.delete(chunk.toolCallId);
        return;
      default:
        return;
    }
  }

  /**
   * Whether the latest message has a tool call waiting on a client, as on
   * Think: an approval, or a call with no result to a tool a client
   * answers. A call to any other tool was the server's to run; unanswered
   * in a stored reply, it is dead (a removed tool, or an MCP tool not yet
   * reconnected, included).
   */
  protected hasPendingInteraction(): boolean {
    const answerable = new Set(this.#unexecutedToolNames());
    // A reply still streaming: its calls with no result yet, as 0.24's
    // accumulator held them.
    for (const calls of this.#liveCalls.values()) {
      for (const call of calls.values()) {
        if (call.approval || answerable.has(call.toolName)) return true;
      }
    }
    const last = this.#transcript.messages.at(-1);
    const parts = last?.parts ?? [];
    if (!parts.some((part) => "toolCallId" in part)) return false;
    return parts.some((part) => {
      if (!("toolCallId" in part)) return false;
      if (part.state === "approval-requested") return true;
      if (part.state !== "input-available") return false;
      return answerable.has(
        getToolName(part as Parameters<typeof getToolName>[0])
      );
    });
  }

  /**
   * Resolve `true` once no operation is open and nothing waits on a client,
   * or `false` when `timeout` milliseconds pass first, as in 0.24.
   */
  protected async waitUntilStable(options?: {
    timeout?: number;
  }): Promise<boolean> {
    const deadline =
      options?.timeout != null ? Date.now() + options.timeout : null;
    const session = this.harness.session();
    for (;;) {
      // Listen before looking, so a change in between still wakes us. The
      // waiter goes when this round ends, however it ends.
      let wake!: () => void;
      const ended = new Promise<void>((resolve) => {
        wake = resolve;
        this.#stableWaiters.push(resolve);
      });
      // A wait on an open operation ends with this round.
      const round = new AbortController();
      try {
        const [open] = await session.pending();
        // A decision's continuation still queued is work to come.
        const owed =
          open === undefined &&
          (await this.getQueue(DECISION_CONTINUATION_QUEUE_ID)) !== undefined;
        if (open === undefined && !owed) {
          await this.#refresh();
          if (!this.hasPendingInteraction()) return true;
        } else if (open !== undefined) {
          // A run's end is told before its operation has settled, and
          // nothing is told after: the oldest open operation settling
          // wakes this round too, so it looks again.
          session.wait(open.operationId, round.signal).then(wake, wake);
        }
        if (deadline === null) {
          await ended;
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          ended.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), remaining);
          })
        ]);
        clearTimeout(timer);
        if (timedOut) return false;
      } finally {
        round.abort();
        const index = this.#stableWaiters.indexOf(wake);
        if (index !== -1) this.#stableWaiters.splice(index, 1);
      }
    }
  }

  // ── Turns ─────────────────────────────────────────────────────────

  runTurn(options: RunTurnWait): Promise<TurnResult>;
  runTurn(options: RunTurnSubmit): Promise<SubmitMessagesResult>;
  runTurn(options: RunTurnStream): Promise<void>;
  async runTurn(
    options: RunTurnOptions
  ): Promise<TurnResult | SubmitMessagesResult | void> {
    if (options === null || typeof options !== "object") {
      throw new TypeError("runTurn: options must be an object");
    }
    // As in 0.24: the same checks, in the same order, with the same words.
    const mode = (options as { mode?: unknown }).mode ?? "wait";
    if (mode !== "wait" && mode !== "submit" && mode !== "stream") {
      throw new TypeError(
        'runTurn: mode must be "wait", "submit", or "stream"'
      );
    }
    if (mode !== "wait" && (options as RunTurnWait).continuation === true) {
      throw new TypeError(
        'runTurn: continuation is only supported with mode: "wait"'
      );
    }
    if (mode === "stream" && !(options as RunTurnStream).callback) {
      throw new TypeError('runTurn: mode "stream" requires callback');
    }
    if (mode !== "wait" && options.input === undefined) {
      throw new TypeError(`runTurn: mode "${mode}" requires input`);
    }
    if (mode === "stream") {
      const stream = options as RunTurnStream;
      // As in 0.24: static input with no messages streams an empty turn.
      if (
        typeof stream.input !== "function" &&
        runTurnMessages(stream.input as StaticTurnInput).length === 0
      ) {
        await stream.callback.onStart({ requestId: crypto.randomUUID() });
        await stream.callback.onDone();
        return;
      }
      return this.chat(stream.input as TurnInputMessages, stream.callback, {
        ...(stream.signal && { signal: stream.signal }),
        ...(stream.channel !== undefined && { channel: stream.channel })
      });
    }
    if (mode === "submit") {
      const submit = options as RunTurnSubmit;
      // As in 0.24: a submission's input is fixed when it is accepted.
      if (typeof submit.input === "function") {
        throw new Error(
          'runTurn({ mode: "submit" }) does not support function input until _admitTurn (step 3)'
        );
      }
      const messages = runTurnMessages(submit.input as StaticTurnInput);
      return this.submitMessages(messages, {
        ...(submit.submissionId !== undefined && {
          submissionId: submit.submissionId
        }),
        ...(submit.idempotencyKey !== undefined && {
          idempotencyKey: submit.idempotencyKey
        }),
        ...(submit.metadata !== undefined && { metadata: submit.metadata }),
        ...(submit.channel !== undefined && { channel: submit.channel })
      });
    }
    const wait = options as RunTurnWait;
    if (wait.input !== undefined && wait.continuation) {
      throw new TypeError(
        "runTurn: supply either input or continuation: true, not both"
      );
    }
    if (wait.input === undefined && !wait.continuation) {
      throw new TypeError("runTurn: supply either input or continuation: true");
    }
    // As in 0.24: static input with no messages runs no turn.
    if (
      wait.input !== undefined &&
      typeof wait.input !== "function" &&
      runTurnMessages(wait.input as StaticTurnInput).length === 0
    ) {
      return { requestId: "", status: "skipped", continuation: false };
    }
    this.#assertNotInsideTurn("programmatic");
    // As in 0.24: a continuation is continueLastTurn's turn, through an
    // override too; the result carries the reply it wrote.
    if (wait.continuation) {
      const result = await this.continueLastTurn(undefined, {
        ...(wait.signal && { signal: wait.signal }),
        ...(wait.channel !== undefined && { channel: wait.channel })
      });
      const settled = result.requestId
        ? await this.harness.session().wait(result.requestId)
        : undefined;
      await this.#refresh();
      // As in 0.24: the reply only for a turn the override says completed;
      // the structured output whatever it says.
      const message =
        result.status === "completed" &&
        settled?.status === "done" &&
        settled.messageId !== undefined
          ? this.#transcript.messages.find((m) => m.id === settled.messageId)
          : undefined;
      // A `beforeTurn` that asked for structured output gets it parsed.
      const output =
        settled?.status === "done"
          ? this.harness.operationOutput(
              this.harness.session().id,
              result.requestId
            )
          : undefined;
      return {
        ...result,
        continuation: true,
        ...(message && { message: message as unknown as SessionMessage }),
        ...(output !== undefined && { output })
      };
    }
    // As saveMessages: a turn stopped before it starts builds nothing.
    const cut = await this.#cutOffByStop(wait.signal);
    if (cut) return { ...cutOffBeforeStart(cut), continuation: false };
    const session = this.harness.session();
    const input = wait.input;
    const messages =
      typeof input === "function"
        ? await input(this.messages)
        : toInput(
            input as Exclude<
              TurnInputMessages,
              (current: UIMessage[]) => unknown
            >
          );
    const operationId = this.#programmaticTurn();
    // As in 0.24: a function that adds nothing still runs a new reply.
    const receipt =
      messages.length === 0
        ? await this.#replyAgain(operationId)
        : await session.submit(
            // As in 0.24: the channel is stamped on the durable user
            // message, so a continuation or a recovered turn resolves it.
            wait.channel ? stampTurnContext(messages, wait.channel) : messages,
            { operationId }
          );
    wait.signal?.addEventListener(
      "abort",
      () => void session.abort(receipt.operationId),
      { once: true }
    );
    const result = await session.wait(receipt.operationId);
    await this.#refresh();
    const message =
      result.status === "done" && result.messageId !== undefined
        ? this.#transcript.messages.find((m) => m.id === result.messageId)
        : undefined;
    // A `beforeTurn` that asked for structured output gets it parsed.
    const output =
      result.status === "done"
        ? this.harness.operationOutput(session.id, receipt.operationId)
        : undefined;
    return {
      ...saveResult(result),
      continuation: false,
      ...(message && { message: message as unknown as SessionMessage }),
      ...(output !== undefined && { output })
    };
  }

  // ── Submissions ───────────────────────────────────────────────────

  async submitMessages(
    messages: UIMessage[],
    options?: SubmitMessagesOptions
  ): Promise<SubmitMessagesResult> {
    if (messages.length === 0) {
      throw new Error("submitMessages requires at least one message");
    }
    const metadata = admittedSubmissionMetadata(options?.metadata);
    const { submissionId, idempotencyKey } = options ?? {};
    if (submissionId !== undefined && idempotencyKey) {
      // Think's message for a pair that names two submissions; the harness
      // refuses the pair too.
      const session = this.harness.session().id;
      const keyed = await this.harness.keyedOperation(session, idempotencyKey);
      const byId = await this.harness.inspection(session, submissionId);
      if (
        (keyed !== undefined && keyed !== submissionId) ||
        (byId?.idempotencyKey !== undefined &&
          byId.idempotencyKey !== idempotencyKey)
      ) {
        throw new Error(
          "submissionId and idempotencyKey refer to different submissions"
        );
      }
    }
    // As in 0.24: the channel is stamped on the user messages, so the
    // turn that runs them resolves it.
    const receipt = await this.harness
      .session()
      .submit(stampTurnContext(messages, options?.channel), {
        ...(options?.submissionId !== undefined && {
          operationId: options.submissionId
        }),
        submission: true,
        // An empty key is no key, as in 0.24.
        ...(options?.idempotencyKey && {
          idempotencyKey: options.idempotencyKey
        }),
        ...(metadata !== undefined && { metadata })
      });
    const inspection = await this.inspectSubmission(receipt.operationId);
    return {
      ...(inspection ?? {
        submissionId: receipt.operationId,
        status: "pending",
        createdAt: Date.now()
      }),
      accepted: receipt.accepted
    };
  }

  async inspectSubmission(
    submissionId: string
  ): Promise<ThinkSubmissionInspection | null> {
    const status = await this.harness.inspection(
      this.harness.session().id,
      submissionId
    );
    return status ? submissionInspection(status) : null;
  }

  async listSubmissions(
    options?: ListSubmissionsOptions
  ): Promise<ThinkSubmissionInspection[]> {
    const wanted = submissionStatuses(options?.status);
    if (wanted?.length === 0) return [];
    const session = this.harness.session().id;
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    if (!wanted) {
      return (await this.harness.submissions(session, { limit })).map(
        submissionInspection
      );
    }
    // Several submission statuses share a run status (a queued and a
    // started operation are both open runs; an aborted one is a completed
    // run), so a page can hold submissions that were not asked for: read on
    // until `limit` of the wanted ones are found, or there are no more.
    const status = taskStatusesFor(wanted);
    const found: ThinkSubmissionInspection[] = [];
    let after: { operationId: string; createdAt: number } | undefined;
    for (let size = limit; ; size = DELETE_PAGE) {
      const page = await this.harness.submissions(session, {
        status,
        ...(after && { after }),
        limit: size
      });
      for (const item of page) {
        const submission = submissionInspection(item);
        if (!wanted.includes(submission.status)) continue;
        found.push(submission);
        if (found.length === limit) return found;
      }
      const last = page.at(-1);
      if (page.length < size || !last) return found;
      after = { operationId: last.operationId, createdAt: last.createdAt };
    }
  }

  async deleteSubmission(submissionId: string): Promise<boolean> {
    const deleted = await this.harness.deleteSubmission(
      this.harness.session().id,
      submissionId
    );
    // The release's row of it goes too, so a later carry does not bring a
    // deleted submission back.
    if (deleted) this.#forgetInRelease(submissionId);
    return deleted;
  }

  async deleteSubmissions(options?: DeleteSubmissionsOptions): Promise<number> {
    const wanted = (
      submissionStatuses(options?.status) ?? TERMINAL_SUBMISSION_STATUSES
    ).filter(isTerminalSubmissionStatus);
    if (wanted.length === 0) return 0;
    const session = this.harness.session().id;
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
    const matches: readonly ThinkSubmissionStatus[] = wanted;
    const matching = (submission: ThinkSubmissionInspection) =>
      matches.includes(submission.status) &&
      (!options?.completedBefore ||
        (submission.completedAt !== undefined &&
          submission.completedAt < options.completedBefore.getTime()));
    // Oldest accepted first (Think deletes oldest settled first; the two
    // differ only for a submission that settled before an older one).
    // Matched on Think's status, so a run the harness counts as completed
    // but which ended unanswered is not taken for a completed submission.
    // Read a page of `DELETE_PAGE` at a time, each after the last one read, so a
    // long run of submissions that do not match is passed over, never
    // read twice, and no more than a page is in memory.
    let deleted = 0;
    // The last record read, as it was read: it may be deleted by then.
    let after: { operationId: string; createdAt: number } | undefined;
    while (deleted < limit) {
      const listed = await this.harness.submissions(session, {
        status: taskStatusesFor(wanted),
        order: "oldest",
        ...(after !== undefined && { after }),
        limit: DELETE_PAGE
      });
      for (const submission of listed.map(submissionInspection)) {
        if (deleted >= limit) break;
        if (!matching(submission)) continue;
        if (
          await this.harness.deleteSubmission(session, submission.submissionId)
        ) {
          this.#forgetInRelease(submission.submissionId);
          deleted++;
        }
      }
      if (listed.length < DELETE_PAGE) break;
      const last = listed[listed.length - 1];
      after = { operationId: last.operationId, createdAt: last.createdAt };
    }
    return deleted;
  }

  /** Called when a submission's status changes, as in 0.24. */
  protected onSubmissionStatus(
    _submission: ThinkSubmissionInspection
  ): void | Promise<void> {}

  /**
   * The harness's report of a submission's status: Think's events, then
   * the app's hook, before a wait on the submission resolves.
   */
  async #submissionStatus(status: ThinkOperationInspection): Promise<void> {
    const inspection = submissionInspection(status);
    const { submissionId, requestId } = inspection;
    // The stop of a copy the release ended is not the submission's end:
    // read from the report itself too, which a reset does not lose.
    if (
      this.#endedByRelease.has(submissionId) ||
      ("abortReason" in status && status.abortReason === ENDED_BY_RELEASE)
    ) {
      return;
    }
    // A workflow prompt that asks for structured output arms the turn's
    // final-answer tool before its tools are built.
    if (status.status === "running") {
      this.#tellReleaseOfStart(submissionId);
      const schema = workflowPromptContext(inspection.metadata ?? null)?.output
        ?.schema;
      this.#finalAnswer =
        schema === undefined
          ? undefined
          : {
              operationId: status.operationId,
              schema,
              name: THINK_FINAL_ANSWER_TOOL_NAME
            };
    }
    if (status.status === "queued") {
      this._emit("submission:create", {
        submissionId,
        requestId,
        idempotencyKey: inspection.idempotencyKey
      });
    }
    // The workflow that submitted it is told first, as in 0.24, and once
    // per submission: a repeated terminal report (a reset cut the app's
    // hook below short) must not queue an event the workflow already got.
    if (isTerminalSubmissionStatus(inspection.status)) {
      this.#tellReleaseOfEnd(inspection);
      const final =
        this.#finalAnswer?.operationId === status.operationId
          ? this.#finalAnswer
          : undefined;
      if (final) this.#finalAnswer = undefined;
      const progress = status.metadata?.[SUBMISSION_PROGRESS_KEY] as
        | { workflowNotified?: boolean; output?: unknown }
        | undefined;
      const told = progress?.workflowNotified;
      // Marked once the event's delivery is accepted, not before: an
      // accept that fails leaves the next report to send it.
      if (told !== true) {
        sendWorkflowNotification(
          this.tasks,
          inspection,
          // This isolate's answer, or the one kept with the submission
          // when the turn ended in an isolate that is gone.
          final?.output ? final.output.value : progress?.output,
          () =>
            this.tasks.patchMetadata(submissionId, SUBMISSION_PROGRESS_KEY, {
              workflowNotified: true
            })
        );
      }
    }
    this._emit("submission:status", {
      submissionId,
      requestId,
      status: inspection.status
    });
    if (inspection.status === "error" && inspection.error) {
      this._emit("submission:error", {
        submissionId,
        requestId,
        error: inspection.error
      });
      console.error("[Think] Submission failed", {
        submissionId,
        requestId,
        idempotencyKey: inspection.idempotencyKey,
        metadata: inspection.metadata,
        error: inspection.error
      });
    }
    try {
      await this.onSubmissionStatus(inspection);
    } catch (error) {
      console.error("[Think] onSubmissionStatus failed", error);
    }
  }

  async waitForSubmission(
    submissionId: string,
    options?: WaitForSubmissionOptions
  ): Promise<ThinkSubmissionInspection | null> {
    const before = await this.harness.inspection(
      this.harness.session().id,
      submissionId
    );
    if (!before) return null;
    const open = before.status === "queued" || before.status === "running";
    if (
      this.#submissionStatuses.reporting(submissionId) ||
      (open && this.#submissionStatuses.reporting())
    ) {
      // As in 0.24: the hook's own submission, or one still open, settles
      // only after the hook returns.
      throw new Error(
        "waitForSubmission() cannot be called from onSubmissionStatus: the submission settles only after the hook returns"
      );
    }
    // As in 0.24: from inside this agent's running turn, a submission that
    // is still open runs only after that turn ends, so the wait could not.
    // Work an earlier turn left running is not inside a turn any more.
    if (
      open &&
      this.harness.insideOperation(this.harness.session().id) !== undefined
    ) {
      throw new Error(
        "waitForSubmission() cannot be called from inside an active turn: the submission runs only after this turn ends"
      );
    }
    // A timeout stops only the wait: the submission is returned as it is
    // then, still open, or `null` when it was deleted meanwhile.
    const timeout =
      options?.timeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(options.timeoutMs);
    let settled: ThinkOperationInspection | undefined;
    try {
      settled = await this.harness.settled(
        this.harness.session().id,
        submissionId,
        timeout
      );
    } catch (error) {
      if (!timeout?.aborted) throw error;
      return this.inspectSubmission(submissionId);
    }
    // Read again; deleted meanwhile (the app's terminal hook may delete
    // it), the wait still has it as it settled, with a cancel's reason.
    return (
      (await this.inspectSubmission(submissionId)) ??
      submissionInspection(
        settled ?? {
          ...before,
          status: "unanswered",
          reason: "not_found",
          settledAt: before.settledAt ?? Date.now()
        }
      )
    );
  }

  // ── Programmatic chat ─────────────────────────────────────────────

  async chat(
    userMessage: TurnInputMessages,
    callback: StreamCallback,
    options?: ChatOptions
  ): Promise<void> {
    this.#assertNotInsideTurn("rpc");
    // As in 0.24: tools are the agent's own, not the caller's.
    const ignored = (options as { tools?: unknown } | undefined)?.tools;
    if (
      ignored != null &&
      typeof ignored === "object" &&
      Object.keys(ignored).length > 0
    ) {
      console.warn(
        "[Think] chat() no longer accepts options.tools. Define durable tools on the child agent with getTools(), or use runAgentTool()/agentTool() for parent-child orchestration."
      );
    }
    const cut = await this.#cutOffByStop(options?.signal);
    const operationId = crypto.randomUUID();
    if (cut) {
      // As in 0.24: the caller hears the request start. One its own signal
      // stopped hears nothing more; one a reset cut off is told the chat was
      // cleared, since a silent end would read as an answer.
      await callback.onStart({ requestId: operationId });
      if (cut === "cleared" && !options?.signal?.aborted) {
        await callback.onError(CHAT_CLEARED_ERROR);
      }
      return;
    }
    // As in 0.24: the channel and the caller's turn metadata are stamped
    // on the durable user message.
    const given = stampTurnContext(
      typeof userMessage === "function"
        ? await userMessage(this.messages)
        : toInput(userMessage),
      options?.channel,
      options?.metadata
    );
    // As in 0.24: a caller that stopped its request while its message was
    // worked out hears the request start and nothing more. Nothing is
    // stored and the model is not asked.
    if (options?.signal?.aborted) {
      await callback.onStart({ requestId: operationId });
      return;
    }
    // As in 0.24: a message under an id the transcript already holds is
    // not written again; the stored one stands.
    const held = await this.harness.storedIds(
      this.harness.session().id,
      given.map((message) => message.id)
    );
    const messages =
      held.size === 0 ? given : given.filter((m) => !held.has(m.id));
    this.#turns.set(operationId, { trigger: "rpc" });
    // As in 0.24: the caller's client tools, and the function that runs
    // them, are this turn's only. Nothing of them is stored.
    const session = this.harness.session().id;
    if (options?.clientTools?.length) {
      this.harness.lendTools(
        session,
        operationId,
        createToolsFromClientSchemas(
          options.clientTools,
          options.onClientToolCall
            ? { execute: options.onClientToolCall }
            : undefined
        )
      );
    }
    options?.signal?.addEventListener(
      "abort",
      () => this.#stopForCaller(operationId),
      { once: true }
    );
    this.#chatClears.set(operationId, false);
    // As on Think: a caller told its reply was interrupted hears nothing
    // more. The recovered reply is stored and sent to the tabs.
    let interrupted = false;
    const follows = this.#followsInterrupted.has(callback);
    const silenced = () => interrupted && !follows;
    try {
      // As in 0.24: no message to add still streams a new reply over the
      // history as it stands.
      const chat =
        messages.length === 0
          ? (callbacks: ThinkStreamCallback) =>
              this.#streamReply(operationId, callbacks)
          : (callbacks: ThinkStreamCallback) =>
              this.harness
                .session()
                .chat(messages, callbacks, { operationId })
                .then(() => {});
      // As in 0.24, what the caller's `onDone` throws is the caller's to
      // hear: `chat()` rejects with it once the reply has ended. (The
      // harness reports a failed callback and goes on.)
      let doneFailed: { error: unknown } | undefined;
      await chat({
        onStart: () => callback.onStart({ requestId: operationId }),
        onEvent: (json) => (silenced() ? undefined : callback.onEvent(json)),
        onInterrupted: () => {
          if (interrupted) return;
          interrupted = true;
          return callback.onInterrupted?.(
            follows ? { deliversRecoveredReply: true } : undefined
          );
        },
        onDone: async () => {
          if (silenced()) return;
          try {
            await callback.onDone();
          } catch (error) {
            doneFailed = { error };
          }
        },
        onError: (error) => {
          // A stopped turn is not an error: as in 0.24, its caller hears
          // neither `onDone` nor `onError`, and `onChatError` does not run.
          // "aborted" is the harness's reason for a stop, and "withdrawn" for
          // a stop that reached the turn while it waited (see `saveResult`).
          if (error === "aborted" || error === "withdrawn") return;
          // The same hook call as every other path's, made once: here or
          // at the turn's end, whichever comes first.
          const said = this.#reportChatError(
            operationId,
            error,
            this.#overflowed.has(operationId)
              ? {
                  requestId: operationId,
                  stage: "stream",
                  messagesPersisted: true,
                  classification: "context_overflow"
                }
              : {
                  requestId: operationId,
                  stage: this.#streamed.has(operationId) ? "stream" : "turn",
                  messagesPersisted: this.#continued.has(operationId),
                  ...(this.#continued.get(operationId) === true && {
                    continuation: true
                  })
                }
          );
          // A caller told its reply was interrupted hears nothing more.
          return silenced() ? undefined : callback.onError(said);
        }
      });
      if (
        this.#chatClears.get(operationId) === true &&
        !options?.signal?.aborted &&
        !silenced()
      ) {
        await callback.onError(CHAT_CLEARED_ERROR);
      }
      if (doneFailed) throw doneFailed.error;
    } finally {
      this.#chatClears.delete(operationId);
      this.#overflowed.delete(operationId);
      this.#thrown.delete(operationId);
      this.#chatErrorTexts.delete(operationId);
      this.harness.lendTools(session, operationId, undefined);
    }
    await this.#refresh();
  }

  async cancelSubmission(
    submissionId: string,
    reason?: unknown
  ): Promise<CancelSubmissionResult> {
    const before = await this.inspectSubmission(submissionId);
    if (!before) return { outcome: "not_found", submissionId };
    if (before.status !== "pending" && before.status !== "running") {
      return { outcome: "already_terminal", submissionId, submission: before };
    }
    const session = this.harness.session().id;
    // Read before the cancel: the app's terminal hook may delete the record.
    const ids = await this.harness.submittedMessageIds(session, submissionId);
    // Whether its own turn wrote them, also read before the cancel.
    const placed = await this.harness.placed(session, submissionId);
    await this.harness.abort(session, submissionId, cancelReason(reason));
    await this.harness.session().wait(submissionId);
    const after = (await this.inspectSubmission(submissionId)) ?? before;
    // Only a submission whose turn placed its messages applied them: one
    // cancelled before that wrote nothing, even if a message of the same
    // id was already in the conversation.
    const messagesApplied =
      before.status === "running" &&
      placed &&
      ids.length > 0 &&
      (await this.harness.storedIds(session, ids)).size > 0;
    return {
      outcome: "cancelled",
      submissionId,
      previousStatus: before.status,
      messagesApplied,
      submission: after
    };
  }

  /** Stop one turn by its request id; it ends `aborted`. */
  protected abortRequest(requestId: string, reason?: unknown): void {
    this.#noteAgentToolStop(requestId, reason);
    this.#stopForCaller(requestId);
  }

  /**
   * A stop, with a reason, of the turn of an agent-tool run: the run
   * reports that reason to its parent, as in 0.24. Marked at once, so the
   * parent reads it before the stop lands.
   */
  #noteAgentToolStop(requestId: string, reason: unknown): void {
    const text = abortText(reason);
    if (text !== undefined) {
      noteAgentToolStop(this.#agentToolDeps(), requestId, text);
    }
  }

  /**
   * Stop one turn by its request id, as 0.24 did. An agent-tool run
   * whose turn it is reports the reason.
   */
  cancelChat(requestId: string, reason?: string): void {
    this.#noteAgentToolStop(requestId, reason);
    // As in 0.24: synchronous. The stop is asked for when this returns
    // and is kept alive until it lands; a failure is logged there.
    void this.#stopForCaller(requestId).catch(() => {});
  }

  /**
   * The operations their callers stopped, until each ends: a clear that
   * lands while one unwinds did not stop it.
   */
  #callerStops = new Set<string>();
  #stopForCaller(operationId: string): Promise<boolean> {
    this.#callerStops.add(operationId);
    const stopping = this.harness
      .session()
      .abort(operationId)
      .then(
        (stopped) => {
          // Nothing was open under that id, so no turn end will clear it.
          if (!stopped) this.#callerStops.delete(operationId);
          return stopped;
        },
        (error: unknown) => {
          this.#callerStops.delete(operationId);
          throw error;
        }
      );
    void this.keepAliveWhile(() => stopping).catch((error: unknown) =>
      console.error("[Think] Stopping a turn failed", error)
    );
    return stopping;
  }

  /** Stop every turn, running or waiting; each ends `aborted`. */
  protected abortAllRequests(): void {
    this.#stopEveryTurn("stopped");
  }

  /**
   * Stop every turn, running or waiting, and keep the transcript. A
   * `clearMessages` resets the session as well.
   */
  protected resetTurnState(): void {
    this.#stopEveryTurn("cleared");
    // The channel a continuation would extend goes with the turns.
    this.#lastTurnChannel = undefined;
  }

  /**
   * A stop of every turn that is open now. The harness reads the open turns
   * once it is ready, so the turns this shell starts afterwards wait for the
   * stop first, as 0.24's synchronous reset cut them off.
   */
  #stopping: Promise<unknown> = Promise.resolve();
  /** Counts the stops of every turn, so a turn waiting for one sees the next. */
  #stops = 0;
  /** What the latest stop does to a turn it cuts off before it starts. */
  #lastStop: "stopped" | "cleared" = "stopped";
  #stopEveryTurn(kind: "stopped" | "cleared"): void {
    // A decision's continuation still queued is stopped with the rest.
    void this.dequeue(DECISION_CONTINUATION_QUEUE_ID)
      .catch(() => {})
      .then(() => this.#wakeStableWaiters());
    this.#stops++;
    this.#lastStop = kind;
    const stopping =
      kind === "cleared"
        ? this.harness.abort(
            this.harness.session().id,
            undefined,
            SKIPPED_BY_RESET
          )
        : this.harness.session().abort();
    // A failed stop is reported, and does not fail the turns after it.
    this.#stopping = stopping.catch(() => {});
    void this.keepAliveWhile(() => stopping).catch((error: unknown) =>
      console.error("[Think] Stopping every turn failed", error)
    );
  }

  /**
   * Wait for the stop in progress, and say what cut a turn off before it
   * started, if anything: its caller's signal, or another stop that came
   * while it waited (that stop was meant for it too). As in 0.24, a reset
   * skips it as cleared, and `abortAllRequests` stops it.
   */
  async #cutOffByStop(
    signal: AbortSignal | undefined
  ): Promise<"stopped" | "cleared" | undefined> {
    if (signal?.aborted) return "stopped";
    const stops = this.#stops;
    await this.#stopping;
    if (this.#stops !== stops) return this.#lastStop;
    return signal?.aborted ? "stopped" : undefined;
  }

  cancelAllChats(): void {
    // As in 0.24: synchronous. The stop is asked for when this returns
    // and is kept alive until it lands.
    const stopping = (async () => {
      // A decision's continuation still queued is stopped with the rest.
      await this.dequeue(DECISION_CONTINUATION_QUEUE_ID);
      await this.harness.session().abort();
      // The queued continuation counted as work owed: a waiter looks again.
      this.#wakeStableWaiters();
    })();
    void this.keepAliveWhile(() => stopping).catch((error: unknown) =>
      console.error("[Think] Stopping every chat failed", error)
    );
  }

  /**
   * Start the continuation a decision asked for: the reply goes on with
   * the outcomes the transcript holds by now.
   * @internal Queue callback.
   */
  async _cfRunConnectionlessContinuation(payload?: {
    executionId?: string;
    /** The reply that held the paused call when it was decided. */
    pausedIn?: string;
  }): Promise<void> {
    try {
      // One already waiting to start reads the same outcomes.
      const waiting = (await this.harness.session().pending()).some(
        (operation) =>
          operation.status === "queued" &&
          operation.operationId.startsWith(DECISION_CONTINUE_PREFIX)
      );
      if (waiting) return;
      const executionId = payload?.executionId;
      const operationId = `${DECISION_CONTINUE_PREFIX}${executionId ?? crypto.randomUUID()}`;
      // A later reply is not the one that paused: it is left as it is, and
      // the model's answer to the outcome is a message of its own, as on
      // think@0.24.0.
      await this.#refresh();
      const latest = this.#transcript.messages.at(-1);
      if (
        payload?.pausedIn !== undefined &&
        latest?.role === "assistant" &&
        latest.id !== payload.pausedIn
      ) {
        await this.#replyAgain(operationId);
        return;
      }
      await this.harness.session().continue({ operationId });
    } finally {
      this.#wakeStableWaiters();
    }
  }

  // ── Left over from Think's previous engine ────────────────────────

  // Scheduler jobs that the previous engine queued call these by name. The
  // turns they would have recovered are gone after the move, so each
  // completes without doing anything instead of failing on retry.
  /**
   * As in 0.24: how often an interrupted turn is attempted again. `true`
   * keeps the default budget.
   */
  chatRecovery: ChatRecoveryConfig = true;

  /**
   * As in 0.24: decide what an interrupted turn does. Return
   * `{ continue: false }` to give it up; the default continues it within
   * the `chatRecovery` budget.
   */
  protected async onChatRecovery(
    _ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions | void> {
    return {};
  }

  /**
   * As in 0.24: how long a model stream may send nothing before the turn
   * is treated as interrupted. `0`, the default, turns the watchdog off.
   */
  chatStreamStallTimeoutMs = 0;

  /** The running model call's own stall timeout, from `beforeTurn`. */
  #turnStallTimeoutMs: number | undefined;

  #recoveryOptions(): {
    maxAttempts?: number;
    stallTimeoutMs: number;
    chatRecovery?: Exclude<ChatRecoveryConfig, true>;
  } {
    const config = this.chatRecovery;
    const stallTimeoutMs =
      this.#turnStallTimeoutMs ?? this.chatStreamStallTimeoutMs;
    // Think's released config, as it is: the turn definition's recovery
    // budget honours its fields.
    const onExhausted = config === true ? undefined : config.onExhausted;
    // The definition announces a give-up (see the host's `emit`), then
    // the app is told, as in 0.24. The definition names a turn by its
    // run; an app knows it by its request (the operation) id.
    const exhausted = (ctx: ChatRecoveryExhaustedContext) =>
      onExhausted?.(withOperationIds(ctx));
    if (config === true) {
      return { stallTimeoutMs, chatRecovery: { onExhausted: exhausted } };
    }
    const { shouldKeepRecovering } = config;
    return {
      ...(config.maxAttempts !== undefined && {
        maxAttempts: config.maxAttempts
      }),
      stallTimeoutMs,
      chatRecovery: {
        ...config,
        onExhausted: exhausted,
        ...(shouldKeepRecovering && {
          shouldKeepRecovering: (ctx) =>
            shouldKeepRecovering(withOperationIds(ctx))
        })
      }
    };
  }

  /** The operations this isolate marked recovering, until their terminal. */
  readonly #recovering = new Set<string>();
  /**
   * The turns that have sent a chunk since their recovery was last
   * scheduled (or since they started): while one sends, the recovering
   * status is not replayed to a tab that connects. Kept by what the turn
   * sends, not by recovery events, so it holds in an isolate that did not
   * schedule the recovery itself.
   */
  readonly #recoveryAttempts = new Set<string>();

  /** Reset per isolate: the first forwarded chunk after a restart credits. */
  readonly #childProgress = new AgentToolStreamProgressThrottle();

  /**
   * As in 0.24 (N9): forwarding a sub-agent's chunks is progress for the
   * turn that waits on it. The child's output goes to the tabs, not into
   * this turn's stream, so the turn is credited on its run (the credit the
   * chat turn's recovery budget reads), at most once per throttle window.
   * A silent child credits nothing, and its parent is still given up.
   */
  protected override async _onAgentToolStreamProgress(): Promise<void> {
    if (!this.#childProgress.shouldCredit(Date.now())) return;
    // The turn that runs now: after a reset it reruns its tool before any
    // model call, so it is read from the harness, not from this object.
    const session = this.harness.session().id;
    const operationId = (await this.harness.session().pending()).find(
      (operation) => operation.status === "running"
    )?.operationId;
    if (operationId === undefined) return;
    // A turn the dispatch started is named by its request; another by its
    // session too.
    const runId = this.tasks.peek(operationId)
      ? operationId
      : JSON.stringify([session, operationId]);
    const deps = this.harness.chatDeps(session, this.#chatHostDeps());
    this.tasks.patchMetadata(runId, "chat", {
      progressCredit: progressCreditOf(deps, runId) + 1
    });
  }

  /** Clear the recovering status of an operation that ended (#1620). */
  async #endRecovering(
    operationId: string,
    /** A recovery's own end: cleared by what is stored, even if this isolate never marked it (a reset came between). */
    stored = false
  ): Promise<void> {
    this.#recoveryAttempts.delete(operationId);
    if (!this.#recovering.delete(operationId) && !stored) return;
    await setChatRecovering(false, operationId, {
      storage: this.ctx.storage,
      messageType: CHAT_RECOVERING_FRAME,
      broadcast: (frame) => this.broadcast(JSON.stringify(frame)),
      now: Date.now()
    });
  }

  async #onRecovery(context: {
    readonly operationId: string;
    readonly attempt: number;
    readonly partial: UIMessage | undefined;
    readonly recoveryData?: unknown;
    readonly body?: Record<string, unknown>;
    readonly clientTools?: ReadonlyArray<
      NonNullable<ChatRecoveryContext["lastClientTools"]>[number]
    >;
  }): Promise<"continue" | "abandon" | ChatRecoveryOptions> {
    // The recovery incidents a release kept: the ones inactive past their
    // TTL go when a recovery runs, as 0.24 swept them. Nothing writes new
    // ones here. Best-effort: a failed sweep must not fail the recovery.
    try {
      await sweepStaleChatRecoveryIncidents(this.ctx.storage, Date.now());
    } catch (error) {
      console.error(
        "[Think] Released recovery incidents were not swept",
        error
      );
    }
    // As in 0.24: a submission cut off by a reset whose turn started
    // longer ago than the stale window is not recovered. It ends `error`.
    // An attempt that already asked the model in this isolate is a live
    // retry (a stalled stream), which the window does not judge.
    if (this.#turnChannel?.operationId !== context.operationId) {
      const [running] = await this.harness.submissions(
        this.harness.session().id,
        { status: ["running"], limit: 1 }
      );
      if (
        running?.operationId === context.operationId &&
        Date.now() - (running.startedAt ?? running.createdAt) >
          (this.constructor as typeof Think).submissionRecoveryStaleMs
      ) {
        return "abandon";
      }
    }
    // A turn carried over an upgrade continues the reply its release had
    // streamed, which was stored before it: that is its partial.
    const carried = this.#releasedPartials.get(context.operationId);
    this.#releasedPartials.delete(context.operationId);
    // What the release's turn of this submission had stashed, once.
    const stashKey = RELEASED_SUBMISSION_STASH_PREFIX + context.operationId;
    const releasedStash = this.ctx.storage.kv.get<TaskJson>(stashKey);
    if (releasedStash !== undefined) this.ctx.storage.kv.delete(stashKey);
    const ownPartial = (context.partial?.parts.length ?? 0) > 0;
    const parts = [
      ...(ownPartial ? (context.partial?.parts ?? []) : (carried?.parts ?? []))
    ];
    const config = this.chatRecovery;
    const decision = await this.onChatRecovery({
      // One incident per operation: the harness attempts an operation
      // again until it is answered or given up.
      incidentId: context.operationId,
      recoveryRootRequestId: context.operationId,
      attempt: context.attempt,
      maxAttempts:
        config === true
          ? DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS
          : (config.maxAttempts ?? DEFAULT_CHAT_RECOVERY_MAX_ATTEMPTS),
      recoveryKind: parts.length > 0 ? "continue" : "retry",
      streamId: context.operationId,
      requestId: context.operationId,
      // What the interrupted turn was asked with, as 0.24 kept it.
      ...(context.body !== undefined && { lastBody: context.body }),
      ...(context.clientTools !== undefined &&
        context.clientTools.length > 0 && {
          lastClientTools: [...context.clientTools]
        }),
      partialText: parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join(""),
      partialParts: parts,
      recoveryData: context.recoveryData ?? releasedStash ?? null,
      messages: [...this.messages],
      // When the turn started, as 0.24 gave it (not its time in the
      // queue), so an app can refuse stale work.
      createdAt: await this.#turnStartedAt(context.operationId)
    });
    // `persist: false` drops what the release had streamed too, unless it
    // holds a tool's settled result. The turn definition drops only what
    // its own run streamed, and this reply was stored before the run.
    if (
      carried &&
      !ownPartial &&
      decision?.persist === false &&
      !partialHasSettledToolResults(carried.parts as never)
    ) {
      const handle = await this.#rootHandle();
      if (decision.continue === false) {
        await handle.deleteMessages([carried.id]);
      } else {
        // The turn goes on: the reply is left holding nothing, which the
        // turn definition removes before it answers the question again.
        // Deleted here, the turn would find no reply to continue and end.
        await handle.upsertMessage({ ...carried, parts: [] } as never);
      }
    }
    // The app's answer goes to the turn definition as given: it drops the
    // partial for `persist: false`, as 0.24's recovery did.
    if (decision?.continue !== false && decision?.persist !== false) {
      return "continue";
    }
    return { continue: decision.continue, persist: decision.persist };
  }

  async #turnStartedAt(operationId: string): Promise<number> {
    const run = await this.harness.inspection(
      this.harness.session().id,
      operationId
    );
    return run?.startedAt ?? run?.createdAt ?? Date.now();
  }

  // A job think@0.24.0 queued to recover an incident: that recovery does
  // not run after the move, so the messenger reply held for it is
  // released as interrupted (the apology). TEMPORARY: remove in the next
  // minor.
  async _chatRecoveryRetry(data?: Record<string, unknown>): Promise<void> {
    await this.#releaseHeldReply(data);
  }
  async _chatRecoveryContinue(data?: Record<string, unknown>): Promise<void> {
    await this.#releaseHeldReply(data);
  }

  async #releaseHeldReply(data?: Record<string, unknown>): Promise<void> {
    const held =
      typeof data?.incidentId === "string" &&
      (await this.#releasedReplies.release(data.incidentId, "interrupted"));
    if (!held && data) await this.#takeUpReleasedRecovery(data);
  }

  /**
   * A request think@0.24.0 was waiting to retry or continue when the
   * upgrade came (a model error it retries after a backoff, a recovery it
   * had scheduled): its job has come due here. The request is taken up as
   * a turn cut off under its own id, so it is answered, or ends with an
   * error its tab and the hooks hear. A submission's is carried with its
   * submission; one already carried or ended here is left.
   */
  async #takeUpReleasedRecovery(data: Record<string, unknown>): Promise<void> {
    const requestId = data.originalRequestId;
    if (typeof requestId !== "string" || requestId === "") return;
    if (typeof data.recoveredRequestId === "string") return;
    const session = this.harness.session().id;
    if (await this.harness.inspection(session, requestId)) return;
    await this.#importReleasedTurn(requestId, {
      persisted: undefined,
      createdAt: Date.now()
    });
  }

  /**
   * Post a piece of a recovered messenger reply, for a thread's sub-agent,
   * as 0.24 did: only the agent that owns the messenger posts it.
   *
   * @internal
   */
  async _cf_deliverRecoveredMessengerReply(
    input: RecoveredReplyPost
  ): Promise<{ chunks: number }> {
    if (!this.#messengers) {
      throw new Error(
        `Cannot deliver a recovered reply for messenger "${input.messengerId}": this agent has no messenger runtime`
      );
    }
    return this.#messengers.deliverRecoveredReply(input);
  }

  /**
   * TEMPORARY: remove in the next minor. Think's start step for the
   * recovered replies think@0.24.0 kept; the shell runs it at start.
   * @internal
   */
  async _replayMessengerRecoveryDeliveries(): Promise<void> {
    await this.#releasedReplies.importAll();
  }

  /**
   * TEMPORARY: remove in the next minor. Release the reply held for a
   * think@0.24.0 recovery incident, as 0.24 did.
   * @internal
   */
  async _releaseMessengerRecovery(
    incidentId: string,
    outcome: "completed" | "interrupted",
    text?: string
  ): Promise<void> {
    await this.#releasedReplies.release(incidentId, outcome, text);
  }
  async _cfRetryMessengerRecoveryDelivery(): Promise<void> {}

  // ── Harness wiring ────────────────────────────────────────────────

  async #beforeTurn(turn: ThinkTurnContext): Promise<ThinkTurnConfig | void> {
    // The turn's channel, from the stamp on its latest user message, as
    // 0.24 resolved it for a new, continued or recovered turn.
    if (this.#turnChannel?.operationId !== turn.operationId) {
      await this.#restoreNewReply(turn);
      // A context reminder the harness adds as a message of its own is not
      // the turn's user message.
      const history = turn.messages.filter(
        (message) => message.id !== CONTEXT_REMINDER_MESSAGE_ID
      );
      const web = this.#webRequests.delete(turn.operationId);
      const explicit = this.#explicitChannels.get(turn.operationId);
      this.#explicitChannels.delete(turn.operationId);
      const user = [...history].reverse().find((m) => m.role === "user");
      // As in 0.24: a browser's request runs on `web`; a continuation on
      // the channel the last turn ran on; anything else on its stamp. A
      // messenger's message is stamped once its turn starts.
      let channel =
        explicit ??
        (web
          ? "web"
          : ((this.#isContinuation(turn) ? this.#lastTurnChannel : undefined) ??
            channelFromMessages(history)));
      // A browser's new user message is stamped `web` here, as 0.24 stamped
      // it at intake: the client's own write cannot carry the key, and the
      // harness writes the message when its turn starts.
      // (Stamped when it was placed; one placed before that existed, a
      // carried turn's, is stamped here.)
      if (web && user && channelFromMessages([user]) === undefined) {
        await this.#stamp(user.id, "web");
      }
      const messenger =
        channel === undefined && user
          ? this.#messengers?.channelOf(user.id)
          : undefined;
      // As in 0.24, the turn's messenger context: kept on its user
      // message, or the webhook's, stamped with the channel.
      const webhook = user ? this.#messengers?.contextOf(user.id) : undefined;
      // A message's own context is trusted only on a messenger's channel,
      // which only the server stamps: a browser cannot claim a sender.
      const context = this.#trustedMessengerOf(user) ?? webhook;
      this.#ranHere.add(turn.operationId);
      if (context) {
        this.#messengerContexts.set(turn.operationId, context);
        this.#responseContexts.set(turn.operationId, context);
      }
      if (messenger !== undefined && user) {
        channel = messenger;
        await this.#stamp(
          user.id,
          messenger,
          webhook && { messenger: webhook }
        );
      }
      const emit = this._emit as unknown as (
        type: string,
        payload: Record<string, unknown>
      ) => void;
      this.#turnChannel = {
        operationId: turn.operationId,
        channelId: channel,
        context: resolveChannelContext(channel, {
          registry: this.#channels,
          requestId: turn.operationId,
          messengerContext: () => context,
          emit: (event) => emit.call(this, event.type, event.payload)
        }),
        definition: channel ? this.#channels?.get(channel) : undefined
      };
    }
    const channel = this.#turnChannel.context
      ? this.#turnChannel.definition
      : undefined;
    // Every tool on offer, as 0.24's `beforeTurn` saw them, narrowed by
    // the channel's policy.
    const tools = channel?.tools ? channel.tools(turn.toolSet) : turn.toolSet;
    // Resolved only when read, as in 0.24: a `beforeTurn` that sets its
    // own model never needs the default's binding.
    // The step before this call ran its tools: it ends now, before this
    // call's hooks, as an AI SDK step ends before the next `prepareStep`.
    const reply = turn.messages.at(-1);
    // The step that just ended, whose usage the proactive guard reads.
    const lastUsage =
      turn.step > 0 ? this.#openSteps.get(turn.operationId)?.usage : undefined;
    if (turn.step > 0 && reply?.role === "assistant") {
      await this.#endStep(turn.operationId, reply);
    }
    const chosen = await this.getModel();
    // Resolved once per turn (and only when read), as in 0.24: a
    // `getGateway` that reads the turn's state picks one gateway for all
    // of the turn's model calls.
    const kept =
      this.#ownTurn?.operationId === turn.operationId
        ? this.#ownTurn
        : undefined;
    let resolved: LanguageModel | undefined = kept?.defaultModel;
    const resolveDefault = () => {
      resolved ??= this.resolveModel(chosen);
      if (this.#ownTurn?.operationId === turn.operationId) {
        this.#ownTurn.defaultModel = resolved;
      }
      return resolved;
    };
    const identity = this.#turnOf(turn);
    const continuation = this.#isContinuation(turn);
    this.#running = {
      requestId: turn.operationId,
      trigger: identity.trigger,
      continuation
    };
    // The first call of an operation says whether it continues a reply.
    if (!this.#continued.has(turn.operationId)) {
      // A turn that placed a question re-windows a view grown past its
      // budget here, where 0.24 did (after it stores the question), so
      // a warm object holds what Think's holds. Best-effort: a read that
      // fails leaves the view as it is.
      if (!continuation) {
        await this.#transcript.refreshIfNeeded().catch((error: unknown) => {
          console.warn("[Think] Could not re-window the transcript", error);
        });
      }
      this.#recordUnexecutedTools(tools);
      this.#continued.set(turn.operationId, continuation);
      this.#clearsAtStart.set(turn.operationId, this.#clears);
      this.#turnStarted(turn.operationId, identity.trigger, continuation);
    }
    // As in 0.24: the capability block for the turn's tools follows the
    // prompt, unless a `beforeTurn` gives its own.
    const prompt = turn.system ?? this.getSystemPrompt();
    // As in 0.24: the channel's instructions come before the prompt.
    const instructions =
      channel?.instructions && this.#turnChannel.context
        ? typeof channel.instructions === "function"
          ? await channel.instructions(this.#turnChannel.context)
          : channel.instructions
        : undefined;
    const base = instructions ? `${instructions}\n\n${prompt}` : prompt;
    const context = {
      system: systemPromptForTurn(base, tools),
      // As the model would be sent them: older tool results cut, as on
      // Think.
      messages: await turn.modelMessages(),
      tools,
      get model() {
        return resolveDefault();
      },
      continuation,
      // The tab's request body, as in 0.24.
      // A request with no custom fields runs with no body, as in 0.24
      // (the empty body is what cleared the chat's earlier one).
      ...(turn.body !== undefined &&
        Object.keys(turn.body).length > 0 && { body: turn.body }),
      requestId: turn.operationId,
      trigger: identity.trigger,
      abortSignal: turn.signal,
      ...(this.#messengerContexts.has(turn.operationId) && {
        messenger: this.#messengerContexts.get(turn.operationId)
      })
    };
    // As in 0.24, `beforeTurn` runs once per turn; the harness asks
    // before every model call, and later calls reuse what it returned.
    const first = this.#ownTurn?.operationId !== turn.operationId;
    const own = first
      ? await this.beforeTurn(context)
      : (this.#ownTurn?.own ?? undefined);
    if (first) {
      // The message the turn's history ends at (a regenerate's is its
      // question, not the active leaf), for a reactive compaction.
      const leafId = turn.messages
        .filter((message) => message.id !== CONTEXT_REMINDER_MESSAGE_ID)
        .at(-1)?.id;
      this.#ownTurn = {
        operationId: turn.operationId,
        own,
        startedAt: Date.now(),
        ...(resolved && { defaultModel: resolved }),
        ...(leafId !== undefined && { leafId })
      };
    }
    // As in 0.24: a turn may set its own stall timeout. The harness asks
    // before every model call and reads `recovery` right after.
    this.#turnStallTimeoutMs = own?.chatStreamStallTimeoutMs;
    // The sandboxed extensions see the subclass's config, as in 0.24,
    // once per operation: Think prepares a turn once for its whole tool
    // loop, and the harness asks before every model call.
    const folded =
      this.#extensionTurn?.operationId === turn.operationId
        ? this.#extensionTurn.changes
        : undefined;
    const config =
      folded !== undefined
        ? { ...(own ?? {}), ...folded }
        : await this.#extensionHooks.beforeTurn(
            // SAFETY: the fields a turn snapshot reads are all here.
            context as unknown as TurnContext,
            own ?? {}
          );
    if (folded === undefined) {
      // `messages` is the first call's transcript: a later call has the
      // tool results since, so it is not kept.
      const { messages: _messages, ...kept } = changesOf(own ?? {}, config);
      this.#extensionTurn = { operationId: turn.operationId, changes: kept };
    }
    // A channel's `maxTurns` is a default a `beforeTurn` may override.
    this.#turnMaxSteps = config.maxSteps ?? channel?.maxTurns;
    // The model stays lazy, as in 0.24: spreading `context` would read
    // its `model` getter and resolve the default.
    const turnModel = config.model;
    let grantModel: LanguageModel | undefined;
    const self = this;
    await this.#authorizeTurn(
      turn.operationId,
      async () =>
        ({
          system: config.system ?? context.system,
          messages: config.messages ?? context.messages,
          tools: context.tools,
          // Resolved once, when first read.
          get model() {
            return (grantModel ??=
              turnModel !== undefined
                ? self.resolveModel(turnModel)
                : resolveDefault());
          },
          continuation: context.continuation,
          requestId: context.requestId,
          // As in 0.24: the grant sees what started the turn, and its
          // signal, so it can stop its own I/O when the turn stops.
          trigger: context.trigger,
          abortSignal: context.abortSignal
        }) as unknown as TurnContext
    );
    if (this.#ownTurn?.operationId === turn.operationId) {
      this.#ownTurn.stopWhen = config.stopWhen;
    }
    // Then `beforeStep`, before each model call, as the AI SDK's
    // `prepareStep` ran in 0.24. Its fields win for this call.
    // A `beforeTurn` that rewrote the messages rewrote them for the whole
    // turn, as 0.24's base prompt: a later call sends them with what this
    // turn's reply added since.
    if (first && config.messages && this.#ownTurn) {
      this.#ownTurn.messages = config.messages;
      // A continued reply's parts so far are in the rewritten prompt's
      // source already: a later call adds only what this turn adds.
      // The reply it continues, though a context reminder may follow it.
      const continued = [...turn.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      this.#ownTurn.replyParts =
        turn.continuation && continued ? continued.parts.length : 0;
      // Calls of that reply still open now (an approved one that runs
      // after this hook): their outcome is this turn's to add.
      this.#ownTurn.openCalls = new Set(
        (turn.continuation && continued ? continued.parts : []).flatMap(
          (part) =>
            "toolCallId" in part &&
            part.state !== "output-available" &&
            part.state !== "output-error" &&
            part.state !== "output-denied"
              ? [part.toolCallId]
              : []
        )
      );
    }
    const compacted = await this.#compactBeforeStep(turn, lastUsage, tools);
    const rewritten = this.#ownTurn?.messages;
    // This turn's reply, and what follows it (a context reminder), as the
    // harness projects them for this call.
    let replyAt = turn.messages.length - 1;
    while (replyAt >= 0 && turn.messages[replyAt].role !== "assistant") {
      replyAt--;
    }
    const ownReply = replyAt >= 0 ? turn.messages[replyAt] : undefined;
    const added =
      ownReply && !first
        ? [
            {
              ...ownReply,
              parts: [
                // A call that was open when the prompt was rewritten and
                // has its outcome now.
                ...ownReply.parts
                  .slice(0, this.#ownTurn?.replyParts ?? 0)
                  .filter(
                    (part) =>
                      "toolCallId" in part &&
                      this.#ownTurn?.openCalls?.has(part.toolCallId) === true &&
                      (part.state === "output-available" ||
                        part.state === "output-error" ||
                        part.state === "output-denied")
                  ),
                ...ownReply.parts.slice(this.#ownTurn?.replyParts ?? 0)
              ]
            },
            ...turn.messages.slice(replyAt + 1)
          ].filter((m) => m.parts.length > 0)
        : [];
    const turnMessages = compacted
      ? compacted
      : rewritten === undefined
        ? undefined
        : added.length === 0
          ? rewritten
          : [
              ...rewritten,
              ...withoutRepeatedCalls(
                rewritten,
                await convertToModelMessages(added, {
                  tools,
                  ignoreIncompleteToolCalls: true
                })
              )
            ];
    // As in 0.24, whose stream has started when `prepareStep` runs: the
    // reply begins here, and a tab that comes back is offered it.
    const startWriter = config.messageMetadata ?? this.messageMetadata;
    const startContinuation = first
      ? turn.continuation
      : (this.#ownTurn?.continuation ?? turn.continuation);
    turn.begin(
      startWriter && turn.step === 0
        ? ({ part }) =>
            startWriter({
              // SAFETY: the parts are the AI SDK's stream parts.
              part: part as Parameters<MessageMetadataCallback>[0]["part"],
              continuation: startContinuation
            })
        : undefined
    );
    const step: StepFields = isMethodOverridden(this, "beforeStep")
      ? (((await this.beforeStep({
          stepNumber: turn.step,
          steps: previousSteps(turn),
          get model() {
            return config.model !== undefined
              ? self.resolveModel(config.model)
              : resolveDefault();
          },
          messages: turnMessages ?? context.messages,
          experimental_context: undefined
        } as unknown as PrepareStepContext)) ?? {}) as StepFields)
      : {};
    const stepSystem = systemText(step.instructions ?? step.system);
    const system =
      stepSystem ??
      config.instructions ??
      config.system ??
      systemPromptForTurn(
        base,
        config.tools ? { ...tools, ...config.tools } : tools
      );
    const model = step.model ?? config.model;
    // Without an override, the turn's one resolution of the default.
    // As in 0.24, the model the grant was given is the one the call uses,
    // unless a step changed it: a string override is resolved once.
    const sent =
      model === undefined
        ? resolveDefault()
        : model === turnModel
          ? (grantModel ??= this.resolveModel(model))
          : this.resolveModel(model);
    const messages = step.messages ?? turnMessages;
    // A narrowing channel limits the tools the model is offered.
    // A narrowing channel limits the tools the model is offered, and a
    // selection cannot bring back a tool it removed.
    const selected = step.activeTools ?? config.activeTools;
    const chosenTools = channel?.tools
      ? (selected ?? Object.keys(tools)).filter((name) => name in tools)
      : selected;
    // A workflow turn that asked for structured output ends by calling the
    // final-answer tool, as in 0.24: the prompt says so, and a tool call
    // is required.
    const final =
      this.#finalAnswer?.operationId === turn.operationId
        ? this.#finalAnswer
        : undefined;
    // As in 0.24: with tools of its own the turn must call one each step,
    // else the final-answer tool; and on its last permitted step, that one.
    const lastStep =
      final !== undefined &&
      step.toolChoice === undefined &&
      // The turn's own limit: its override, else its channel's, as 0.24.
      turn.step >= (this.#turnMaxSteps ?? this.maxSteps) - 1;
    const pinned = final && { type: "tool" as const, toolName: final.name };
    const toolChoice = lastStep
      ? pinned
      : (step.toolChoice ??
        config.toolChoice ??
        (final
          ? Object.keys(tools).some((name) => name !== final.name)
            ? "required"
            : pinned
          : undefined));
    // A turn that names its active tools keeps the final-answer tool on.
    const activeTools =
      final && lastStep
        ? [final.name]
        : final && chosenTools
          ? [...chosenTools, final.name]
          : chosenTools;
    // As in 0.24: a step's provider options are merged onto the turn's.
    const providerOptions = mergedOptions(
      config.providerOptions,
      step.providerOptions
    );
    // `maxRetries: 0` asks for one try: an unclassified provider error is
    // then not tried again by the turn either.
    if (config.maxRetries === 0) this.#singleTry.add(turn.operationId);
    else this.#singleTry.delete(turn.operationId);
    const callSettings = defined({
      topP: config.topP,
      topK: config.topK,
      presencePenalty: config.presencePenalty,
      frequencyPenalty: config.frequencyPenalty,
      stopSequences: config.stopSequences,
      seed: config.seed,
      maxRetries: config.maxRetries,
      // As in 0.24, where one `streamText` call ran the whole turn: the
      // turn's total is what is left of it at this model call.
      timeout: remainingTurnTimeout(
        config.timeout,
        Date.now() - (this.#ownTurn?.startedAt ?? Date.now())
      ),
      headers: config.headers,
      // As in 0.24: the turn's telemetry, under either spelling. The
      // harness adds the agent, the conversation and the turn to it.
      experimental_telemetry: config.telemetry ?? config.experimental_telemetry,
      experimental_transform: config.experimental_transform,
      experimental_repairToolCall: config.repairToolCall
    });
    // As in 0.24: recorded once the turn is prepared, so a continuation
    // never extends a turn whose preparation threw.
    if (first) this.#lastTurnChannel = this.#turnChannel.channelId;
    const writer = config.messageMetadata ?? this.messageMetadata;
    // Whether the turn continues a reply, as 0.24 told the writer: the
    // turn's own value, from its first call, not each call's.
    if (first && this.#ownTurn) {
      this.#ownTurn.continuation = turn.continuation;
    }
    const turnContinuation = this.#ownTurn?.continuation ?? turn.continuation;
    // The writer hears the reply's finish once, when the harness ends the
    // turn's stream (`finishMetadata`), with the last call's finish part.
    if (writer && this.#ownTurn?.operationId === turn.operationId) {
      this.#ownTurn.finishWrite = (part) =>
        writer({
          // SAFETY: the parts are the AI SDK's stream parts.
          part: part as Parameters<MessageMetadataCallback>[0]["part"],
          continuation: turnContinuation
        });
    }
    const sentSystem =
      final && typeof system === "string"
        ? [system, thinkFinalAnswerInstruction(final.name)]
            .filter(Boolean)
            .join("\n\n")
        : system;
    return {
      model: sent,
      ...(typeof sentSystem === "string" && { system: sentSystem }),
      ...(messages && { messages }),
      ...(activeTools && { activeTools: [...activeTools] }),
      ...(toolChoice !== undefined && {
        // SAFETY: Think's and the harness's tool choice are the AI SDK's.
        toolChoice: toolChoice as ThinkTurnConfig["toolChoice"]
      }),
      ...(providerOptions !== undefined && {
        // SAFETY: provider options are JSON by the AI SDK's contract.
        providerOptions: providerOptions as NonNullable<
          ThinkTurnConfig["providerOptions"]
        >
      }),
      ...(config.maxOutputTokens !== undefined && {
        maxOutputTokens: config.maxOutputTokens
      }),
      ...(config.temperature !== undefined && {
        temperature: config.temperature
      }),
      // The rest of Think's call settings, as `streamText` takes them.
      ...(Object.keys(callSettings).length > 0 && { callSettings }),
      // As in 0.24: a workflow turn's answer is its final-answer tool's
      // input, which takes the place of the AI SDK's structured output.
      ...(config.output !== undefined &&
        final === undefined && { output: config.output }),
      sendReasoning: config.sendReasoning ?? this.sendReasoning,
      // As in 0.24: the turn's writer, else the agent's, told whether the
      // turn continues a reply.
      ...(writer && {
        messageMetadata: ({ part }: { readonly part: unknown }) => {
          // As 0.24's one stream for the whole turn: the writer hears the
          // turn's start once, on its first call, and its finish once, on
          // the call that ends it (not a tool round's).
          const kind = (part as { type?: string }).type;
          if (kind === "start" && turn.step > 0) return undefined;
          if (kind === "finish") {
            if (this.#ownTurn?.operationId === turn.operationId) {
              this.#ownTurn.lastFinish = part;
            }
            return undefined;
          }
          return writer({
            // SAFETY: the parts are the AI SDK's stream parts.
            part: part as Parameters<MessageMetadataCallback>[0]["part"],
            continuation: turnContinuation
          });
        }
      })
    } as ThinkTurnConfig;
  }

  /** Stamp `channel` on stored user message `id`, unless it has one. */
  async #stamp(
    id: string,
    channel: string,
    extra?: Record<string, unknown>
  ): Promise<void> {
    const handle = await this.#rootHandle();
    const stored = await handle.getMessage(id);
    if (!stored || stored.role !== "user") return;
    if (channelFromMessages([stored as UIMessage]) !== undefined) return;
    const [stamped] = stampTurnContext(
      [
        extra
          ? {
              ...(stored as UIMessage),
              metadata: {
                ...(stored.metadata as Record<string, unknown> | undefined),
                ...extra
              }
            }
          : (stored as UIMessage)
      ],
      channel
    );
    await handle.updateMessage(stamped as SessionMessage);
  }

  /** The input a human approved for a call, from the latest reply. */
  async #approvedInput(
    toolCallId: string
  ): Promise<{ found: false } | { found: true; input: unknown }> {
    const leaf = await (await this.#rootHandle()).getLatestLeaf();
    for (const part of leaf?.parts ?? []) {
      const record = part as {
        toolCallId?: unknown;
        input?: unknown;
        approval?: { approved?: unknown };
      };
      if (
        record.toolCallId === toolCallId &&
        record.approval?.approved === true
      ) {
        return { found: true, input: record.input };
      }
    }
    return { found: false };
  }

  async #beforeToolCall(call: {
    readonly operationId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
    readonly step?: number;
    readonly messages?: readonly ModelMessage[];
    readonly signal?: AbortSignal;
  }): Promise<ThinkToolCallDecision | void> {
    // `afterToolCall` sees the input the model gave, as in 0.24, even when
    // the call runs with one `beforeToolCall` substituted.
    const kept = {
      operationId: call.operationId,
      input: call.input,
      started: Date.now()
    };
    this.#modelInputs.set(call.toolCallId, kept);
    let decision: ToolCallDecision | void;
    try {
      decision = await this.beforeToolCall({
        type: "tool-call",
        toolName: call.toolName,
        toolCallId: call.toolCallId,
        input: call.input,
        // As the AI SDK's tool-call event in 0.24: the step the call was
        // made in, the messages its `execute` gets, the turn's stop.
        stepNumber: call.step,
        messages: call.messages ?? [],
        abortSignal: call.signal,
        requestId: call.operationId
      } as unknown as ToolCallContext);
    } catch (error) {
      // As a throwing `execute`: the call settles as a tool error, with
      // the error as the AI SDK words it in 0.24.
      return { action: "block", reason: String(error) };
    }
    // The call's time starts once it is decided.
    kept.started = Date.now();
    if (!decision) return;
    switch (decision.action) {
      case "block":
        // As in 0.24, a blocked call answers the model with the reason.
        return {
          action: "substitute",
          output:
            decision.reason ??
            `Tool "${call.toolName}" was blocked by beforeToolCall.`
        };
      case "substitute":
        return { action: "substitute", output: decision.output };
      default:
        return {
          action: "run",
          ...("input" in decision && { input: decision.input })
        };
    }
  }

  /**
   * As in 0.24: with `contextOverflow.reactive`, an overflowing call
   * compacts the session and the turn runs again, `beforeTurn` included.
   * Without it, or when compaction can't shorten the history, the
   * overflow ends the turn.
   */
  async #onContextOverflow(
    operationId: string,
    signal: AbortSignal
  ): Promise<boolean> {
    // A stopped turn is not compacted, nor run again; nor one whose retry
    // budget is zero, as 0.24 counted it.
    const config = this.contextOverflow;
    if (!config?.reactive || signal.aborted) return false;
    if ((config.maxRetries ?? 1) <= 0) return false;
    // The branch the turn answers, as 0.24 compacted it (a regenerate
    // answers an earlier message than the active leaf).
    const leafId =
      this.#ownTurn?.operationId === operationId
        ? this.#ownTurn.leafId
        : undefined;
    let shortened = false;
    try {
      shortened = Boolean(await this.session.compact(leafId));
    } catch (error) {
      console.warn(
        `[Think] context-overflow compaction failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    this._emit("chat:context:compacted", {
      reason: "reactive",
      shortened,
      requestId: operationId,
      attempt: 1
    });
    // Stopped while it compacted: the turn ends.
    if (signal.aborted) return false;
    if (shortened && this.#ownTurn?.operationId === operationId) {
      // The retry is the same turn run again: its hooks run again.
      this.#ownTurn = undefined;
      this.#extensionTurn = undefined;
    }
    return shortened;
  }

  /**
   * Think's proactive guard (`contextOverflow.proactive`): when the step
   * before reported input tokens past the budget, compact the session and
   * send this call the compacted history with the turn's reply so far.
   * Best-effort: on any failure the call goes on unchanged.
   */
  async #compactBeforeStep(
    turn: ThinkTurnContext,
    usage: LanguageModelUsage | undefined,
    tools: ToolSet
  ): Promise<ModelMessage[] | undefined> {
    const guard = this.contextOverflow?.proactive;
    const own = this.#ownTurn;
    if (!guard || guard.maxInputTokens <= 0) return undefined;
    if (own?.operationId !== turn.operationId) return undefined;
    // The turn's reply, and what the harness projects after it for this
    // call (the context reminder), found by role, not position.
    let replyAt = turn.messages.length - 1;
    while (replyAt >= 0 && turn.messages[replyAt].role !== "assistant") {
      replyAt--;
    }
    const reply = replyAt >= 0 ? turn.messages[replyAt] : undefined;
    const after = turn.messages.slice(replyAt + 1);
    // The compacted history, then the live reply (never a stored copy of
    // it under the same id) and the call's projection after it.
    // Cut as every call's history is, by the agent's `truncationStep`:
    // older messages' text and tool results shortened, the recent ones
    // (the live reply among them) whole.
    const withLive = async (head: UIMessage[]) => {
      const history = head.filter((m) => m.id !== reply?.id);
      const messages = [...history, ...(reply ? [reply] : []), ...after];
      // The cutoff counts the compacted history only, as every call's
      // counts the stored transcript: the live reply and what follows it
      // stay whole without moving it.
      const keepRecent =
        messages.length -
        history.length +
        truncationKeepRecent(history.length, this.truncationStep);
      const cut = truncateOlderMessages(messages, {
        keepRecent,
        toolOutputs: false
      }) as UIMessage[];
      return truncateOlderToolResults(
        await convertToModelMessages(cut, {
          tools,
          ignoreIncompleteToolCalls: true
        }),
        cut,
        { keepRecent }
      );
    };
    // Once compacted, every later call of the turn sends the compacted
    // history: the harness's own transcript for the turn predates it.
    const compactedHead = own.compactedHead;
    const tried = own.proactive ?? 0;
    const used = usage?.inputTokens ?? usage?.totalTokens;
    const due =
      tried < Math.max(1, guard.maxCompactions ?? 1) &&
      used != null &&
      Number.isFinite(used) &&
      used >= guard.maxInputTokens * (guard.headroom ?? 0.9);
    if (!due) return compactedHead ? withLive(compactedHead) : undefined;
    try {
      // The attempt counts, so a no-op compaction isn't tried every step.
      own.proactive = tried + 1;
      // The branch the turn answers, not the session's active one (a
      // regenerate answers an earlier message).
      // The turn's leaf before its reply: its question, or the last message
      // a programmatic input supplied (an assistant's too).
      const question =
        replyAt > 0
          ? turn.messages[replyAt - 1]?.id
          : turn.messages[turn.messages.length - 1]?.id;
      const shortened = Boolean(await this.session.compact(question));
      this._emit("chat:context:compacted", {
        reason: "proactive",
        shortened
      });
      if (!shortened) {
        return compactedHead ? withLive(compactedHead) : undefined;
      }
      // Through the context's projection, as every other call's history:
      // the reminders recorded on its messages, and those a summary hides,
      // are sent again.
      const stored = await this.session.getHistory(question);
      const head = (
        this.#context ? await this.#context.project(stored) : stored
      ) as UIMessage[];
      own.compactedHead = head;
      return await withLive(head);
    } catch (error) {
      console.warn(
        `[Think] proactive context compaction failed; proceeding without it: ${error instanceof Error ? error.message : String(error)}`
      );
      return compactedHead ? withLive(compactedHead) : undefined;
    }
  }

  /**
   * As in 0.24, a turn's `stopWhen` beside its `maxSteps`: once a step
   * meets a condition, the turn ends after that step's tools ran.
   */
  /**
   * As in 0.24, a turn's `stopWhen` beside its `maxSteps`, checked when a
   * step is settled: at once for a step without tool calls, else once its
   * server tools have returned (the AI SDK checks after the step's tools).
   * The steps are given with their usage and finish reason. Once met, the
   * turn makes no further model call.
   */
  async #stepEndedForStop(
    operationId: string,
    step: number,
    message: UIMessage,
    segment: number,
    meta: { usage?: LanguageModelUsage; finishReason?: string }
  ): Promise<void> {
    const own = this.#ownTurn;
    if (own?.operationId !== operationId || !own.stopWhen) return;
    const metas = (own.stepMeta ??= []);
    metas[step] = meta;
    // Only the calls the harness will run report back: one that is
    // settled already (its input didn't parse) or the provider ran is
    // not waited on.
    const calls = (
      stepResultOf(message, segment).toolCalls as Array<{
        toolCallId: string;
      }>
    ).filter((call) => {
      const part = message.parts.find(
        (p) => "toolCallId" in p && p.toolCallId === call.toolCallId
      ) as { state?: string; providerExecuted?: boolean } | undefined;
      return part?.state === "input-available" && !part.providerExecuted;
    });
    if (calls.length === 0) {
      await this.#checkStopWhen(own, step, message, segment, []);
      return;
    }
    own.pendingStop = {
      step,
      message,
      segment,
      waiting: new Set(calls.map((call) => call.toolCallId)),
      results: []
    };
  }

  /** A server tool of the step returned: check `stopWhen` once all have. */
  async #toolSettledForStop(
    operationId: string,
    result: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly ok: boolean;
      readonly output?: unknown;
    }
  ): Promise<void> {
    const own = this.#ownTurn;
    const pending = own?.pendingStop;
    if (own?.operationId !== operationId || !pending) return;
    if (!pending.waiting.delete(result.toolCallId)) return;
    if (result.ok) {
      pending.results.push({
        type: "tool-result",
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        input: result.input,
        output: result.output
      });
    }
    if (pending.waiting.size > 0) return;
    own.pendingStop = undefined;
    await this.#checkStopWhen(
      own,
      pending.step,
      pending.message,
      pending.segment,
      pending.results
    );
  }

  async #checkStopWhen(
    own: {
      readonly stopWhen?: TurnConfig["stopWhen"];
      readonly stepMeta?: Array<{
        usage?: LanguageModelUsage;
        finishReason?: string;
      }>;
    },
    step: number,
    message: UIMessage,
    segment: number,
    settled: unknown[]
  ): Promise<void> {
    if (!own.stopWhen) return;
    const conditions = Array.isArray(own.stopWhen)
      ? own.stopWhen
      : [own.stopWhen];
    const steps: unknown[] = [];
    for (let at = segment - step, n = 0; at <= segment; at++, n++) {
      const result = stepResultOf(message, at);
      const meta = own.stepMeta?.[n] ?? {};
      steps.push({
        ...result,
        // The step being settled has its tools' results from their calls.
        ...(at === segment &&
          settled.length > 0 && {
            toolResults: [...result.toolResults, ...settled]
          }),
        usage: meta.usage,
        finishReason: meta.finishReason
      });
    }
    // SAFETY: a condition reads the steps' calls, results, usage and finish.
    const met = await Promise.all(
      conditions.map((condition) =>
        condition({ steps } as unknown as Parameters<typeof condition>[0])
      )
    );
    if (met.some(Boolean)) this.#turnMaxSteps = step + 1;
  }

  #classify(error: unknown, operationId?: string): ThinkErrorClass {
    // As in 0.24: the app's classifier wins, hearing the turn it
    // classifies for; without a verdict from it, what the provider's
    // error says.
    let classification: ChatErrorClassification | void = undefined;
    if (isMethodOverridden(this, "classifyChatError")) {
      try {
        classification = this.classifyChatError(error, {
          ...(operationId !== undefined && { requestId: operationId }),
          stage: "stream"
        });
      } catch (err) {
        console.warn(
          `[Think] classifyChatError threw; treating as unclassified: ${err instanceof Error ? err.message : String(err)}`
        );
        return "fail";
      }
    }
    // The object the model's call threw, for `onChatError`, while this
    // isolate lives.
    if (operationId !== undefined) this.#thrown.set(operationId, error);
    const appSaid = classification !== undefined;
    classification ??= classifyProviderError(error);
    const overflow = classification === "context_overflow";
    // The operation's latest failure decides how its caller hears it: an
    // overflow, or (after a retry that failed otherwise) not.
    if (operationId !== undefined) {
      if (overflow) this.#overflowed.add(operationId);
      else this.#overflowed.delete(operationId);
    }
    if (overflow) return "context-overflow";
    // A transient or rate-limited error is tried again within
    // chatRecovery's budget. An app's own classification wins; without one,
    // a platform transient (a lost connection) is tried again too.
    // The app's verdict or, without one, the provider's: a 429 or a 503 is
    // tried again too.
    // Without the app's verdict, a turn whose `beforeTurn` asked for no
    // retries ends on the provider's error, as in 0.24.
    const single =
      !appSaid && operationId !== undefined && this.#singleTry.has(operationId);
    if (
      !single &&
      (classification === "transient" || classification === "rate_limit")
    ) {
      return "retry";
    }
    return !appSaid && !single && isPlatformTransientError(error)
      ? "retry"
      : "fail";
  }

  /**
   * Operations a context overflow ended, until their caller is told, so
   * it hears the error as an overflow, as in 0.24. One entry per running
   * operation at most, deleted when reported or at the turn's end.
   */
  readonly #overflowed = new Set<string>();
  /** Turns whose `beforeTurn` set `maxRetries: 0`, until they settle. */
  readonly #singleTry = new Set<string>();

  /** The error each open turn's model call last threw, as thrown. */
  readonly #thrown = new Map<string, unknown>();

  /** What the app's `onChatError` returned for a failed turn, as text. */
  readonly #chatErrorTexts = new Map<string, string>();

  /**
   * The app's `onChatError` for a failed turn, once, whichever path the
   * turn came by, with the request and where it failed, as 0.24 handed
   * it. The error is the object the model's call threw when the turn
   * ended with it in this isolate; after a restart only its text is left.
   * Returns what the hook returned, as text: the caller's callback and the
   * `chat:request:failed` event both carry it.
   */
  #reportChatError(
    operationId: string,
    reason: string,
    context: ChatErrorContext,
    thrown: unknown = this.#thrown.get(operationId)
  ): string {
    const said = this.#chatErrorTexts.get(operationId);
    if (said !== undefined) return said;
    const error =
      thrown !== undefined &&
      (errorText(thrown) === reason ||
        // A long message, as a given-up turn's result keeps it: cut.
        errorText(thrown).slice(0, GAVE_UP_TEXT_MAX) === reason)
        ? thrown
        : new Error(reason);
    let text = reason;
    try {
      text = errorText(this.onChatError(error, context));
    } catch (hookError) {
      console.error("[Think] onChatError threw", hookError);
    }
    this.#chatErrorTexts.set(operationId, text);
    return text;
  }

  /** The root session's Sessions handle, which the harness hands over on first use. */
  async #rootHandle(): Promise<Session> {
    if (!this.#handle) await this.harness.session().messages();
    if (!this.#handle)
      throw new Error("The harness did not configure the root session");
    return this.#handle;
  }

  /**
   * Run one media-eviction pass queued on the Agent queue, by a sub-agent
   * facet, as in 0.24.
   * @internal Queue callback.
   */
  async _cfEvictAgedMedia(): Promise<void> {
    await this.#mediaEviction.run();
  }

  async #sync(): Promise<void> {
    await this.#transcript.sync();
  }

  /**
   * Bring the view up to date at a boundary, as 0.24 did: the session's
   * change feed patches it after every write, so storage is read again
   * only when the view cannot answer (not hydrated, marked stale, or a
   * window that has grown past its allowance).
   */
  async #refresh(): Promise<void> {
    await this.#transcript.refreshIfNeeded();
  }

  /** The host side of the shared chat dispatch: storage, sockets, events. */
  /**
   * What a tab is sent as the chat's messages. As 0.24 sent
   * `this.messages`: the view as it stands, which holds what this
   * lifetime appended until its next re-window. A connect does not
   * re-window it; a write outside a turn is read first (`reread`).
   */
  async #clientTranscript(reread: boolean): Promise<readonly UIMessage[]> {
    if (reread) await this.#transcript.sync();
    return this.#transcript.messages;
  }

  #chatHostDeps() {
    return {
      kv: this.ctx.storage.kv,
      // The list a tab is sent by the shared dispatch (a request that
      // ended while its tab was away) is this agent's view of the chat
      // too, bounded by `hydrationByteBudget`, never the whole transcript.
      transcript: (reread: boolean) => this.#clientTranscript(reread),
      webSockets: {
        getConnections: () => this.getConnections(),
        // Frames are made with no tab connected when something else reads
        // them: a parent waiting for an agent-tool run's first frame, or an
        // app's own `broadcast`.
        observed: () =>
          this.#agentToolTailWaits.size > 0 ||
          this.broadcast !== Think.prototype.broadcast,
        // Through `broadcast`, as in 0.24, so an app's override is handed
        // every frame a turn sends.
        broadcast: (text: string, without: string[]) => {
          if (this.#agentToolFrame(text) === "suppress") return;
          this.broadcast(text, without);
        }
      },
      emit: (type: string, payload: Record<string, unknown>) => {
        // As in 0.24 (#1620): a scheduled recovery reads as recovering
        // until the incident ends, for the tabs now and one that connects.
        if (type === "chat:recovery:scheduled") {
          const requestId = String(payload.requestId);
          this.#recovering.add(requestId);
          this.#recoveryAttempts.delete(requestId);
          void setChatRecovering(true, requestId, {
            storage: this.ctx.storage,
            messageType: CHAT_RECOVERING_FRAME,
            broadcast: (frame) => this.broadcast(JSON.stringify(frame)),
            now: Date.now()
          }).catch((error) =>
            console.error("[Think] The recovering status was not set", error)
          );
        } else if (
          type === "chat:recovery:completed" ||
          type === "chat:recovery:skipped" ||
          type === "chat:recovery:failed" ||
          type === "chat:recovery:exhausted"
        ) {
          void this.#endRecovering(String(payload.requestId), true).catch(
            (error) =>
              console.error(
                "[Think] The recovering status was not cleared",
                error
              )
          );
        }
        // A reply that failed as it streamed is reported once, by the
        // turn's end below (a message error, then the failed request, as
        // in 0.24): the definition's own report of it is not repeated.
        if (type === "chat:request:failed" && payload.stage === "stream") {
          return;
        }
        // A give-up names the turn by its request id, as an app knows it.
        if (type === "chat:recovery:exhausted") {
          payload = withOperationIds(
            payload as unknown as ChatRecoveryExhaustedContext
          ) as unknown as Record<string, unknown>;
        }
        // As in 0.24: a request that could not be read is the app's
        // `onChatError` to hear, and the event carries what it returned.
        // (The tab's end frame is the dispatch's, with the parser's text.)
        if (type === "chat:request:failed" && payload.stage === "parse") {
          const wrapped = this.onChatError(new Error(String(payload.error)), {
            requestId: String(payload.requestId),
            stage: "parse",
            messagesPersisted: false
          });
          payload = { ...payload, error: errorText(wrapped) };
        }
        (
          this._emit as unknown as (
            type: string,
            payload: Record<string, unknown>
          ) => void
        ).call(this, type, payload);
      }
    };
  }

  /** Route this Agent's connections through ThinkChat's handlers. */
  #installProtocol(): void {
    const onConnect = this.onConnect.bind(this);
    this.onConnect = async (connection: Connection, ctx: ConnectionContext) => {
      // A sub-agent's tab is the sub-agent's to answer, as in 0.24. Asked
      // of the request: the connection is not marked as the child's yet.
      if (this._cf_requestTargetsSubAgent(ctx.request)) {
        return onConnect(connection, ctx);
      }
      // The session's open operations, read once for this connect: the
      // chat's connect and the resume offer below both ask.
      const open = await this.harness.session().pending();
      for (const handlers of this.#handlers) {
        await handlers.onConnect?.(connection, ctx, open);
      }
      // A turn streams or waits to: the tab is offered its stream through
      // the shared dispatch, the one resume path (H2c), as AIChatAgent's is.
      const session = this.harness.session().id;
      if (open.length > 0) {
        await resumeChat(
          this.harness.chatDeps(session, this.#chatHostDeps()),
          { ...this.harness.chatLane(session), arrival: this.#arrival() },
          connection
        );
      }
      return onConnect(connection, ctx);
    };
    const onMessage = this.onMessage.bind(this);
    this.onMessage = async (connection: Connection, message: WSMessage) => {
      if (this._cf_connectionTargetsSubAgent(connection)) {
        return onMessage(connection, message);
      }
      // As in 0.24: a browser's chat request runs on the `web` channel.
      const asked = chatRequestOf(message);
      const request = asked?.id;
      if (asked) {
        this.#webRequests.add(asked.id);
        if (asked.replies) this.#repliesSent.set(asked.id, asked.replies);
      }
      // A tab's chat frames go through the shared chat dispatch (H2c), onto
      // the harness's root session.
      const session = this.harness.session().id;
      // A stop of a turn that has started goes to the harness, the one
      // keeper of what it streamed (its reply's branch, client tools and
      // events); a request still waiting keeps its place on the dispatch.
      const stopped = cancelledRequestOf(message);
      if (stopped !== undefined) {
        const status = await this.harness.session().inspect(stopped);
        // A turn waiting out a retry's backoff is not running: the
        // dispatch ends it, keeps what it streamed and reports its
        // recovery as stopped by the user, as in 0.24.
        const waiting = this.tasks.peek(stopped);
        const backingOff =
          waiting?.status === "pending" && waiting.waitReason === "retry";
        if (status?.status === "running" && !backingOff) {
          await this.harness.session().abort(stopped);
          return;
        }
      }
      if (
        await chatDispatch(
          this.harness.chatDeps(session, this.#chatHostDeps()),
          { ...this.harness.chatLane(session), arrival: this.#arrival() },
          connection,
          message
        )
      ) {
        // A clear drops the client tools the tabs declared, with the chat:
        // the ones an earlier release kept too, as its own clear from a
        // tab dropped them, so a rollback does not bring them back.
        if (isChatClear(message)) {
          await this.harness.forgetClientTools(session);
          this.#clearReleasedRequestContext();
        }
        // A request the dispatch ended without a run (dropped, or refused)
        // is forgotten now; one that runs, when it settles.
        if (
          request !== undefined &&
          !(await this.harness.inspection(session, request))
        ) {
          this.#webRequests.delete(request);
          this.#repliesSent.delete(request);
        }
        // A request that waits behind a turn shows on every tab at once.
        if (request !== undefined) await this.#chat.showWaiting();
        return;
      }
      for (const handlers of this.#handlers) {
        if ((await handlers.onMessage?.(connection, message)) === true) {
          // A request that started nothing (refused, or a resend of one
          // that ended) is forgotten now; one that runs, when it settles.
          if (
            request !== undefined &&
            !(await this.harness.inspection(this.harness.session().id, request))
          ) {
            this.#webRequests.delete(request);
            this.#repliesSent.delete(request);
          }
          return;
        }
      }
      return onMessage(connection, message);
    };
    const onClose = this.onClose.bind(this);
    this.onClose = async (connection, code, reason, wasClean) => {
      // The chat's in-memory records of the tab go with it: the stream it
      // was offered, the resume it waited for.
      if (!this._cf_connectionTargetsSubAgent(connection)) {
        const session = this.harness.session().id;
        forgetTab(
          this.harness.chatDeps(session, this.#chatHostDeps()),
          connection.id
        );
      }
      if (this._cf_connectionTargetsSubAgent(connection)) {
        return onClose(connection, code, reason, wasClean);
      }
      for (const handlers of this.#handlers) {
        await handlers.onClose?.(connection, code, reason, wasClean);
      }
      return onClose(connection, code, reason, wasClean);
    };
    const onRequest = this.onRequest.bind(this);
    this.onRequest = async (request: Request) => {
      const handled =
        (await this.#chat.onRequest({ request })) ??
        (await this.#messengers?.receive(request));
      return handled ?? onRequest(request);
    };
  }
  // ── Detached agent-tool runs this agent started ──────────────────────

  /**
   * The message put back into the chat when a `detached: { notify: true }`
   * run ends, as 0.24 worded it. Override it (an empty string sends none).
   */
  protected formatDetachedCompletion(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): string {
    const label = `Background task "${run.agentType}" (run ${run.runId})`;
    switch (result.status) {
      case "completed":
        return result.summary
          ? `${label} finished:\n\n${result.summary}`
          : `${label} finished successfully.`;
      case "error":
        return `${label} failed${result.error ? `: ${result.error}` : "."}`;
      case "aborted":
        return `${label} was cancelled.`;
      case "interrupted":
        return result.reason === "budget-exceeded"
          ? `${label} ran out of time before completing and was stopped.`
          : `${label} was interrupted before completing${result.error ? `: ${result.error}` : "."}`;
      default:
        return `${label} ended (${result.status}).`;
    }
  }

  /**
   * The message put into the chat when a `detached: { onMilestones }`
   * milestone is reached, as 0.24 worded it. Override it (an empty string
   * sends none).
   */
  protected formatDetachedMilestone(
    run: AgentToolRunInfo,
    milestone: AgentToolMilestone
  ): string {
    const label = `Background task "${run.agentType}" (run ${run.runId})`;
    const detail =
      milestone.data !== undefined
        ? `\n\n${JSON.stringify(milestone.data, null, 2)}`
        : "";
    return `${label} reached milestone "${milestone.name}".${detail}`;
  }

  /**
   * `detached: { notify: true }`: the run's end becomes a submitted turn,
   * once per run and status, as in 0.24.
   */
  async _cfDetachedNotifyFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    const text = this.formatDetachedCompletion(run, result);
    if (!text) return;
    await this.submitMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text }]
        }
      ],
      {
        idempotencyKey: `detached-finish:${run.runId}:${result.status}`,
        metadata: {
          source: run.notifySource ?? "detached-agent-tool",
          runId: run.runId,
          agentType: run.agentType,
          status: result.status
        }
      }
    );
  }

  /**
   * A milestone of a detached run, as in 0.24: `"narrate"` adds an
   * assistant line (no model call, once per run and name); `"react"`
   * submits a user turn (once per run and name).
   */
  protected override async _deliverDetachedMilestone(
    run: AgentToolRunInfo,
    milestone: AgentToolMilestone,
    mode: "react" | "narrate"
  ): Promise<void> {
    const text = this.formatDetachedMilestone(run, milestone);
    if (!text) return;
    const metadata = {
      source: run.notifySource ?? "detached-agent-tool",
      runId: run.runId,
      agentType: run.agentType,
      milestone: milestone.name
    };
    if (mode === "narrate") {
      await this.addMessages([
        {
          id: `detached-ms:${run.runId}:${milestone.name}`,
          role: "assistant",
          parts: [{ type: "text", text }],
          metadata
        }
      ]);
      return;
    }
    await this.submitMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text }]
        }
      ],
      { idempotencyKey: `detached-ms:${run.runId}:${milestone.name}`, metadata }
    );
  }

  /**
   * A detached run's delivery that could land mid-turn (`serialize`) waits
   * for the turn running now to end, as 0.24 ran it between turns; an
   * explicit cancel may come from inside a turn, so it runs at once.
   */
  protected override async _runDetachedDelivery(
    invoke: () => Promise<void>,
    options?: { serialize?: boolean }
  ): Promise<void> {
    if (options?.serialize) {
      const session = this.harness.session();
      for (const operation of await session.pending()) {
        if (operation.status === "running") {
          await session.wait(operation.operationId);
        }
      }
    }
    await super._runDetachedDelivery(invoke, options);
  }

  // ── As an agent tool ────────────────────────────────────────────────
  // A parent runs this agent as a tool through these methods. The run is
  // one operation of the root session, `agent-tool:<runId>`, so every
  // attempt of its turn (a reset replays it) stays that run.

  /** The message an agent-tool run's input becomes. */
  protected formatAgentToolInput(input: unknown): UIMessage {
    const text =
      typeof input === "string" ? input : JSON.stringify(input, null, 2);
    return {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text }]
    };
  }

  /** A completed agent-tool run's output. Default: none. */
  protected getAgentToolOutput(_runId: string): unknown {
    return undefined;
  }

  /** A completed agent-tool run's summary. Default: its reply's text. */
  protected getAgentToolSummary(runId: string, output: unknown): string {
    const text = this.#agentToolReplyText.get(runId);
    if (text) return text;
    if (typeof output === "string") return output;
    if (output !== undefined) {
      try {
        return JSON.stringify(output);
      } catch {
        return String(output);
      }
    }
    return "";
  }

  /** The text of a completed agent-tool run's reply, while its result is made. */
  readonly #agentToolReplyText = new Map<string, string>();

  /**
   * The agent-tool runs a release kept in its own tables
   * (`cf_agent_tool_child_runs`, with their milestones), onto the runs this
   * version reads, once: a finished one keeps its result, progress and
   * milestones; one still running ends as an error, since nothing here owns
   * its turn. A root drops the tables; a sub-agent empties them.
   */
  async #carryReleasedAgentToolRuns(): Promise<void> {
    await carryForwardAgentToolRuns(
      this.#agentToolDeps(),
      this.ctx.storage.sql,
      RELEASED_THINK_AGENT_TOOL_TABLES,
      this.harness.chatLane(this.harness.session().id).definition,
      // A run whose turn the release kept as a fiber waits for that fiber's
      // recovery, which carries the turn on as the run's and comes here
      // again.
      (requestId) => this.#releasedFiberTurnWaits(requestId)
    );
  }

  /** Whether a release's fiber for the turn of `requestId` is still open. */
  #releasedFiberTurnWaits(requestId: string): boolean {
    const name = `${RELEASED_CHAT_TURN_DEFINITION}:${requestId}`;
    // Still in the release's own fiber table: this start's carry of that
    // table comes after this step.
    if (legacyFiberOpen(this.ctx.storage, name)) return true;
    return this.tasks
      .peekList({ definition: FIBER_TASK, status: ["pending", "running"] })
      .some(
        (record) =>
          this.tasks.inputOf<{ name?: unknown }>(record.runId)?.name === name
      );
  }

  /** What a release's fiber turn stashed, before or after its carry. */
  #releasedFiberSnapshot(requestId: string): unknown {
    const name = `${RELEASED_CHAT_TURN_DEFINITION}:${requestId}`;
    const legacy = legacyFiberSnapshot(this.ctx.storage, name);
    if (legacy !== undefined) return legacy;
    const run = this.tasks
      .peekList({ definition: FIBER_TASK, status: ["pending", "running"] })
      .find(
        (record) =>
          this.tasks.inputOf<{ name?: unknown }>(record.runId)?.name === name
      );
    return run ? this.tasks.checkpointOf(run.runId, "snapshot") : undefined;
  }

  /** The chat module's side of this agent, for its agent-tool turns. */
  #agentToolDeps() {
    return this.harness.chatDeps(
      this.harness.session().id,
      this.#chatHostDeps()
    );
  }

  /**
   * Parents waiting for an agent-tool turn's stream to open, by the turn's
   * id: its first frame wakes them.
   */
  readonly #agentToolTailWaits = new Map<string, Set<() => void>>();

  /**
   * A frame a turn sends: it wakes the parents waiting on its turn, and a
   * chunk of a run started with `eventDelivery: "terminal"` is not sent to
   * this agent's own tabs, as in 0.24.
   */
  #agentToolFrame(text: string): "send" | "suppress" {
    if (
      this.#agentToolTailWaits.size === 0 &&
      !text.includes(AGENT_TOOL_OPERATION_PREFIX)
    ) {
      return "send";
    }
    let frame: { id?: unknown; done?: unknown };
    try {
      frame = JSON.parse(text) as { id?: unknown; done?: unknown };
    } catch {
      return "send";
    }
    if (typeof frame.id !== "string") return "send";
    const waiting = this.#agentToolTailWaits.get(frame.id);
    if (waiting) {
      this.#agentToolTailWaits.delete(frame.id);
      for (const wake of waiting) wake();
    }
    if (frame.done === true) {
      this.#agentToolTerminalOnly.delete(frame.id);
      return "send";
    }
    // Fixed when the run starts: read once per turn, not per frame.
    let terminalOnly = this.#agentToolTerminalOnly.get(frame.id);
    if (terminalOnly === undefined) {
      terminalOnly =
        agentToolTurnOf(this.#agentToolDeps(), frame.id)?.terminalOnly === true;
      this.#agentToolTerminalOnly.set(frame.id, terminalOnly);
    }
    return terminalOnly ? "suppress" : "send";
  }

  /**
   * Whether a streaming agent-tool turn sends this agent's tabs only its
   * end, by the turn's id, until its end frame.
   */
  readonly #agentToolTerminalOnly = new Map<string, boolean>();

  /**
   * `reportProgress`: frames coalesced as in 0.24, kept on the run's
   * metadata and put on its live reply, so a parent following it and this
   * agent's tabs see them as they come.
   */
  readonly #agentToolProgress = new AgentToolProgressEmitter({
    resolveActiveRun: () => {
      const requestId = runningChatTurn();
      if (!requestId) return null;
      const meta = agentToolTurnOf(this.#agentToolDeps(), requestId);
      return meta ? { runId: meta.runId, requestId } : null;
    },
    broadcast: (_requestId, body) => {
      const deps = this.#agentToolDeps();
      liveTurnsOf(deps.streams)
        .get(deps.session ?? "")
        ?.inject(JSON.parse(body) as UIMessageChunk);
    },
    persistSnapshot: (runId, snapshot, at) => {
      recordAgentToolProgress(this.#agentToolDeps(), agentToolTurnId(runId), {
        kind: "progress",
        snapshot: { ...snapshot, at }
      });
    },
    persistMilestone: (runId, name, data, at) => {
      const id = agentToolTurnId(runId);
      const fields = (
        this.tasks.peek(id)?.metadata as
          | { agentTool?: Record<string, unknown> }
          | undefined
      )?.agentTool;
      const sequence = Object.keys(fields ?? {}).filter((key) =>
        key.startsWith("milestone:")
      ).length;
      recordAgentToolProgress(this.#agentToolDeps(), id, {
        kind: "milestone",
        milestone: {
          name,
          sequence,
          at,
          ...(data !== undefined && { data })
        } as AgentToolMilestone
      });
      return sequence;
    }
  });

  override async reportProgress<T = unknown>(
    progress: AgentToolProgress<T>,
    options?: { persist?: boolean }
  ): Promise<void> {
    if (this.#agentToolProgress.report(progress, options) === "inactive") {
      console.warn(
        "[think] reportProgress() was called outside of an active agent-tool run; ignoring. Call it from within a turn that is running as a sub-agent."
      );
    }
  }

  async startAgentToolRun(
    input: unknown,
    options: {
      runId: string;
      signal?: AbortSignal;
      eventDelivery?: "full" | "terminal";
    }
  ): Promise<AgentToolRunInspection> {
    const { runId } = options;
    const turnId = agentToolTurnId(runId);
    const deps = this.#agentToolDeps();
    // A start of a run this agent has returns it.
    if (!deps.tasks.peek(turnId)) {
      // A parent that stopped before the run started starts nothing.
      if (options.signal?.aborted) {
        return {
          runId,
          status: "aborted",
          startedAt: Date.now(),
          error: abortText(options.signal.reason) ?? "cancelled"
        };
      }
      await this.#refresh();
      this.#turns.set(turnId, { trigger: "agent-tool" });
      // The run is a server turn on the chat's lane under its own id.
      await startAgentToolTurn(
        deps,
        this.harness.chatLane(this.harness.session().id),
        runId,
        this.formatAgentToolInput(input),
        {
          terminalOnly: options.eventDelivery === "terminal",
          startMessageId: this.messages.at(-1)?.id ?? null
        }
      );
    }
    // A parent that stops while the run waits or runs cancels it.
    options.signal?.addEventListener(
      "abort",
      () => void this.cancelAgentToolRun(runId, options.signal?.reason),
      { once: true }
    );
    return (
      (await this.inspectAgentToolRun(runId)) ?? {
        runId,
        status: "running",
        startedAt: Date.now()
      }
    );
  }

  async cancelAgentToolRun(runId: string, reason?: unknown): Promise<void> {
    const id = agentToolTurnId(runId);
    // A stop with no reason is recorded with none, as in 0.24.
    const text = abortText(reason) ?? "";
    const status = this.tasks.peek(id)?.status;
    // Marked at once, so a parent reads it aborted before the stop lands.
    if (status === "pending" || status === "running") {
      this.tasks.patchMetadata(id, "agentTool", { cancelled: text });
    }
    // The harness keeps what a started turn streamed, and withdraws one
    // that waits. The run records the caller's reason, and none when the
    // caller gave none. The cancel returns once it is asked, as in 0.24:
    // the run already reads aborted, and a turn held in a hook that does
    // not watch its signal (an app's `onChatRecovery`) ends when it returns.
    const stopping = this.harness
      .abort(this.harness.session().id, id, text === "" ? undefined : text)
      .catch((error: unknown) => {
        console.error("[Think] An agent-tool run's stop failed", error);
      });
    this.ctx.waitUntil(stopping);
  }

  async inspectAgentToolRun(
    runId: string,
    // `reconcile: false` asks for the stored state without sealing a stale
    // run first. This inspection never seals one (Tasks recovers a run
    // itself), so both read the same.
    _options?: { reconcile?: boolean }
  ): Promise<AgentToolRunInspection | null> {
    const inspection = await this.#inspectAgentToolRun(runId);
    // A stop that gave no reason reports none.
    if (inspection?.status === "aborted" && inspection.error === "") {
      const { error: _error, ...rest } = inspection;
      return rest as AgentToolRunInspection;
    }
    return inspection;
  }

  async #inspectAgentToolRun(
    runId: string
  ): Promise<AgentToolRunInspection | null> {
    const id = agentToolTurnId(runId);
    // How the operation ended is the harness's to say: its run's result is
    // the operation's outcome.
    // A run carried from a release was never the harness's operation: what
    // the release recorded stands.
    const meta = agentToolTurnOf(this.#agentToolDeps(), id) as
      | { result?: unknown; carriedInInput?: unknown }
      | undefined;
    const carried =
      meta?.carriedInInput === true ||
      (meta?.result !== undefined &&
        !isOperationOutcome(this.tasks.peek(id)?.result));
    const ended = carried
      ? undefined
      : await this.harness.inspection(this.harness.session().id, id);
    const unanswered = ended?.status === "unanswered" ? ended : undefined;
    const inspection = inspectAgentToolTurn(
      this.#agentToolDeps(),
      runId,
      (messageId) =>
        unanswered
          ? { output: undefined, summary: null }
          : this.#agentToolResult(runId, messageId)
    );
    if (!inspection || !unanswered) return inspection;
    const {
      output: _output,
      summary: _summary,
      ...base
    } = inspection as {
      output?: unknown;
      summary?: string;
    } & AgentToolRunInspection;
    // A turn reset skips the run, as in 0.24: an error, not a cancel.
    if (unanswered.abortReason === SKIPPED_BY_RESET) {
      return {
        ...base,
        status: "error",
        error: "Agent tool run was skipped before the child could finish."
      };
    }
    if (inspection.status === "aborted") return inspection;
    if (
      unanswered.abortReason !== undefined ||
      unanswered.reason === "aborted" ||
      unanswered.reason === "withdrawn"
    ) {
      return {
        ...base,
        status: "aborted",
        ...(unanswered.abortReason !== undefined && {
          error: unanswered.abortReason
        })
      };
    }
    return {
      ...base,
      status: "error",
      error: saidOf(unanswered) ?? "Agent tool run failed"
    };
  }

  /**
   * A completed run's output and summary, made once from its reply and
   * kept on the run, so a later read returns the same result.
   */
  #agentToolResult(
    runId: string,
    messageId: string | undefined
  ): { output: unknown; summary: string | null } {
    const reply = messageId
      ? this.messages.find((message) => message.id === messageId)
      : undefined;
    const text = reply?.parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .filter((part) => part.length > 0)
      .join("\n");
    if (text) this.#agentToolReplyText.set(runId, text);
    try {
      const output = this.getAgentToolOutput(runId);
      const summary = this.getAgentToolSummary(runId, output);
      this.tasks.patchMetadata(agentToolTurnId(runId), "agentTool", {
        result: {
          ...(output !== undefined && { output }),
          summary
        } as TaskJson
      });
      return { output, summary };
    } finally {
      this.#agentToolReplyText.delete(runId);
    }
  }

  async getAgentToolChunks(
    runId: string,
    options?: { afterSequence?: number }
  ): Promise<AgentToolStoredChunk[]> {
    return agentToolTurnChunks(this.#agentToolDeps(), runId, options);
  }

  /**
   * Follow the run: its chunks after `afterSequence`, then each chunk its
   * reply streams, until the run ends or `signal` aborts. Cancelling the
   * stream only detaches.
   *
   * The stream carries newline-delimited JSON, one chunk a line, as bytes:
   * a stream that crosses the sub-agent's RPC boundary can carry nothing
   * else. It is typed as the chunks it encodes, as released.
   */
  async tailAgentToolRun(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<AgentToolStoredChunk>> {
    return (await this.#tailAgentToolRunBytes(
      runId,
      options
    )) as unknown as ReadableStream<AgentToolStoredChunk>;
  }

  async #tailAgentToolRunBytes(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<Uint8Array>> {
    const tail = await tailAgentToolTurn(this.#agentToolDeps(), runId, options);
    if (tail) return tail;
    // Returned at once, so the parent's deadlines apply from here: a turn
    // that has not opened its stream is waited for in the first read.
    let inner: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        inner ??= (
          await this.#agentToolTailOnceOpen(runId, options)
        ).getReader();
        const next = await inner.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: async (reason) => {
        await inner?.cancel(reason);
      }
    });
  }

  /**
   * Run `runId`'s tail once its turn has opened its stream (its first frame
   * wakes the wait), or the chunks it has when it ended or was stopped.
   */
  async #agentToolTailOnceOpen(
    runId: string,
    options?: { afterSequence?: number; signal?: AbortSignal }
  ): Promise<ReadableStream<Uint8Array>> {
    const id = agentToolTurnId(runId);
    const open = () => {
      const status = this.tasks.peek(id)?.status;
      return status === "pending" || status === "running";
    };
    if (open() && !options?.signal?.aborted) {
      let wake!: () => void;
      const started = new Promise<void>((resolve) => (wake = resolve));
      const waits = this.#agentToolTailWaits.get(id) ?? new Set();
      waits.add(wake);
      this.#agentToolTailWaits.set(id, waits);
      // A stop wakes the wait too.
      options?.signal?.addEventListener("abort", wake, { once: true });
      try {
        await Promise.race([started, this.tasks.wait(id).then(() => {})]);
      } finally {
        options?.signal?.removeEventListener("abort", wake);
        waits.delete(wake);
        if (waits.size === 0 && this.#agentToolTailWaits.get(id) === waits) {
          this.#agentToolTailWaits.delete(id);
        }
      }
      if (!options?.signal?.aborted) {
        const tail = await tailAgentToolTurn(
          this.#agentToolDeps(),
          runId,
          options
        );
        if (tail) return tail;
      }
    }
    // Not streaming: the chunks there are, page by page, then the end.
    const encoder = new TextEncoder();
    let after = options?.afterSequence;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const page = await this.getAgentToolChunks(runId, {
          ...(after !== undefined && { afterSequence: after })
        });
        if (page.length === 0) {
          controller.close();
          return;
        }
        after = page[page.length - 1].sequence;
        controller.enqueue(
          encoder.encode(
            page.map((chunk) => `${JSON.stringify(chunk)}\n`).join("")
          )
        );
      }
    });
  }
}

/** A run id (`["", operationId]`) as the operation id it names. */
function operationIdOf(id: string): string {
  if (!id.startsWith("[")) return id;
  try {
    const parsed: unknown = JSON.parse(id);
    return Array.isArray(parsed) && typeof parsed[1] === "string"
      ? parsed[1]
      : id;
  } catch {
    return id;
  }
}

/**
 * A recovery context with its ids as the operation ids an app knows, the
 * ones `onChatRecovery` is given: one incident id across every hook.
 */
function withOperationIds<
  T extends {
    requestId: string;
    recoveryRootRequestId: string;
    incidentId?: string;
    streamId?: string;
  }
>(ctx: T): T {
  return {
    ...ctx,
    requestId: operationIdOf(ctx.requestId),
    recoveryRootRequestId: operationIdOf(ctx.recoveryRootRequestId),
    // The definition derives both from the run id in its own formats
    // (`<run>:`, `chat-turn:<run>`); an app is given the operation id for
    // each, as `onChatRecovery` gives them.
    ...(ctx.incidentId !== undefined && {
      incidentId: operationIdOf(ctx.requestId)
    }),
    ...(ctx.streamId !== undefined && {
      streamId: operationIdOf(ctx.requestId)
    })
  };
}

/** Whether an operation's status says it was stopped (not failed). */
function stoppedStatus(status: { status: string; reason?: string }): boolean {
  return (
    status.status === "unanswered" &&
    (status.reason === "aborted" || status.reason === "withdrawn")
  );
}

/** The operation an agent-tool run is. */
const AGENT_TOOL_OPERATION_PREFIX = "agent-tool:";

/** Whether a run's result is a harness operation's outcome. */
function isOperationOutcome(result: unknown): boolean {
  const status = (result as { status?: unknown } | undefined)?.status;
  return status === "done" || status === "unanswered";
}

/** The tables think@0.24.0 kept its agent-tool child runs in. */
const RELEASED_THINK_AGENT_TOOL_TABLES = {
  runs: "cf_agent_tool_child_runs",
  milestones: "cf_agent_tool_milestones"
} as const;

/** A cancel's reason as text, or `undefined` when none was given. */
function abortText(reason: unknown): string | undefined {
  if (reason instanceof Error) return reason.message;
  return reason === undefined || reason === null ? undefined : String(reason);
}

/** A step that ended, waiting for its tools when it called any. */
type OpenStep = {
  readonly operationId: string;
  readonly step: number;
  readonly finishReason: string | undefined;
  /** Which of the reply's steps it is, counted by `step-start` parts. */
  readonly segment: number;
  /** The step's token usage, when the provider gave it. */
  readonly usage?: LanguageModelUsage;
  /** The AI SDK's record of the step's model call. */
  readonly record?: unknown;
};

/**
 * A turn's `timeout` for one of its model calls: the total is what is left
 * of it after `elapsedMs`, at least one millisecond so the call still ends
 * on the timeout; the per-step and per-chunk limits are per call already.
 */
function remainingTurnTimeout(
  timeout: TurnConfig["timeout"],
  elapsedMs: number
): TurnConfig["timeout"] {
  if (timeout === undefined) return undefined;
  if (typeof timeout === "number") return Math.max(1, timeout - elapsedMs);
  if (timeout.totalMs === undefined) return timeout;
  return { ...timeout, totalMs: Math.max(1, timeout.totalMs - elapsedMs) };
}

/** `over` merged onto `base`, plain objects key by key, as the AI SDK does. */
function mergedOptions(base: unknown, over: unknown): unknown {
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (over === undefined) return base;
  if (!plain(base) || !plain(over)) return over;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    merged[key] = mergedOptions(base[key], value);
  }
  return merged;
}

/** The fields of a `StepConfig` Think applies. */
type StepFields = {
  readonly providerOptions?: unknown;
  readonly model?: ThinkModel;
  readonly instructions?: unknown;
  readonly system?: unknown;
  readonly messages?: TurnConfig["messages"];
  readonly activeTools?: readonly string[];
  readonly toolChoice?: unknown;
};

/**
 * The steps an operation's model calls made before this one, in the AI
 * SDK's step terms, from the reply they are on: the last message, when
 * this is not the first call.
 */
function previousSteps(turn: ThinkTurnContext) {
  const reply = turn.messages.at(-1);
  if (turn.step === 0 || reply?.role !== "assistant") return [];
  const segments = stepSegments(reply);
  const steps = [];
  for (let segment = segments - turn.step + 1; segment <= segments; segment++) {
    steps.push(stepResultOf(reply, segment));
  }
  return steps;
}

/** How many steps a reply has, by its `step-start` parts. */
function stepSegments(message: UIMessage): number {
  return message.parts.filter((part) => part.type === "step-start").length;
}

/**
 * What one step of the reply says (the `segment`-th, by `step-start`
 * parts), in the AI SDK's step terms: its text, reasoning, the tool calls
 * it made and the results it has.
 */
function stepResultOf(message: UIMessage, segment: number) {
  const parts: UIMessage["parts"] = [];
  let seen = 0;
  for (const part of message.parts) {
    if (part.type === "step-start") {
      seen += 1;
      continue;
    }
    // A reply without step parts is one step.
    if (seen === segment || (segment === 0 && seen === 0)) parts.push(part);
  }
  const toolCalls: unknown[] = [];
  const toolResults: unknown[] = [];
  for (const part of parts) {
    if (!isToolUIPart(part)) continue;
    const toolName = getToolName(part);
    toolCalls.push({
      type: "tool-call",
      toolCallId: part.toolCallId,
      toolName,
      input: part.input
    });
    if (part.state === "output-available") {
      toolResults.push({
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName,
        input: part.input,
        output: part.output
      });
    }
  }
  return {
    text: parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
    reasoningText:
      parts
        .map((part) => (part.type === "reasoning" ? part.text : ""))
        .join("") || undefined,
    toolCalls,
    toolResults
  };
}

/**
 * A step's `instructions` or `system` as text: a string, or the text of
 * the system messages the AI SDK also takes there.
 */
function systemText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const messages = Array.isArray(value) ? value : value ? [value] : [];
  const texts = messages.flatMap((message: unknown) => {
    const content = (message as { content?: unknown } | null)?.content;
    return typeof content === "string" ? [content] : [];
  });
  return texts.length > 0 ? texts.join("\n\n") : undefined;
}

/**
 * A UI chunk as the AI SDK's stream has it in Think's `onChunk`: a tool's
 * output is a `tool-result` (or `tool-error`) part, a delta carries its
 * `text`. Other chunks pass as they are.
 */
function streamPartOf(
  chunk: UIMessageChunk,
  calls: Map<string, { toolName: string; input: unknown }>,
  stored: (
    toolCallId: string
  ) => { toolName: string; input: unknown } | undefined
): unknown {
  const named = (toolCallId: string) =>
    calls.get(toolCallId) ?? stored(toolCallId);
  switch (chunk.type) {
    case "tool-input-error":
      // The AI SDK reports a call it couldn't parse as an invalid call.
      calls.set(chunk.toolCallId, {
        toolName: chunk.toolName,
        input: chunk.input
      });
      return {
        type: "tool-call",
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        input: chunk.input,
        invalid: true,
        error: chunk.errorText,
        ...(chunk.providerExecuted && { providerExecuted: true }),
        ...(chunk.dynamic && { dynamic: true })
      };
    case "tool-input-start":
      return {
        type: "tool-input-start",
        id: chunk.toolCallId,
        toolName: chunk.toolName
      };
    case "tool-input-delta":
      return {
        type: "tool-input-delta",
        id: chunk.toolCallId,
        delta: chunk.inputTextDelta
      };
    case "tool-input-available": {
      // The call, as the AI SDK's stream has it; its result names it again.
      calls.set(chunk.toolCallId, {
        toolName: chunk.toolName,
        input: chunk.input
      });
      return {
        type: "tool-call",
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        input: chunk.input,
        ...(chunk.providerExecuted && { providerExecuted: true }),
        ...(chunk.dynamic && { dynamic: true })
      };
    }
    case "tool-output-available":
      return {
        type: "tool-result",
        toolCallId: chunk.toolCallId,
        ...named(chunk.toolCallId),
        output: chunk.output,
        ...(chunk.preliminary && { preliminary: true })
      };
    case "tool-output-error":
      return {
        type: "tool-error",
        toolCallId: chunk.toolCallId,
        ...named(chunk.toolCallId),
        error: chunk.errorText
      };
    default:
      return "delta" in chunk ? { ...chunk, text: chunk.delta } : chunk;
  }
}

/** `fields` without its undefined ones. */
function defined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  ) as Partial<T>;
}

/** The fields `folded` set or changed relative to `own`. */
function changesOf(own: TurnConfig, folded: TurnConfig): TurnConfig {
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(folded)) {
    if ((own as Record<string, unknown>)[key] !== value) changes[key] = value;
  }
  // SAFETY: every key is one of `folded`'s, a TurnConfig's.
  return changes as TurnConfig;
}

// The approval methods are client-callable, as in 0.24.
for (const method of [
  Think.prototype.pendingExecutions,
  Think.prototype.pendingApprovals,
  Think.prototype.approveExecution,
  Think.prototype.rejectExecution
]) {
  callable()(method, undefined as unknown as ClassMethodDecoratorContext);
}

/**
 * A browser's chat request, if `message` is one: its id, and the ids of the
 * assistant messages it sent, if any. The frame is parsed once here. Its
 * body is parsed only when it names an assistant message, which a tab's
 * list does once the chat has a reply: one parse of the list per such
 * request, beside the dispatch's own.
 */
function chatRequestOf(
  message: WSMessage
): { id: string; replies?: ReadonlySet<string> } | undefined {
  if (typeof message !== "string") return undefined;
  try {
    const frame = JSON.parse(message) as {
      type?: unknown;
      id?: unknown;
      init?: { body?: unknown };
    };
    if (
      frame.type !== "cf_agent_use_chat_request" ||
      typeof frame.id !== "string"
    ) {
      return undefined;
    }
    const body = frame.init?.body;
    if (typeof body !== "string" || !body.includes('"assistant"')) {
      return { id: frame.id };
    }
    const messages = (JSON.parse(body) as { messages?: unknown }).messages;
    const replies = new Set<string>();
    if (Array.isArray(messages)) {
      for (const sent of messages as Array<{ id?: unknown; role?: unknown }>) {
        if (sent.role === "assistant" && typeof sent.id === "string") {
          replies.add(sent.id);
        }
      }
    }
    return { id: frame.id, ...(replies.size > 0 && { replies }) };
  } catch {
    return undefined;
  }
}

/** The messenger context a user message keeps, if any. */
function messengerOf(
  message: UIMessage | undefined
): MessengerContext | undefined {
  const messenger = (message?.metadata as { messenger?: unknown } | undefined)
    ?.messenger;
  return messenger && typeof messenger === "object"
    ? (messenger as MessengerContext)
    : undefined;
}

/** Whether `value` is an async iterable (not a promise of one). */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === "function"
  );
}

/** `source`, each of its steps run through `inside`. */
function stepsInside<T>(
  source: AsyncIterable<T>,
  inside: <R>(step: () => R) => R
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = inside(() => source[Symbol.asyncIterator]());
      return {
        next: (...args: [] | [unknown]) => inside(() => iterator.next(...args)),
        return: (value?: unknown) =>
          inside(
            () =>
              iterator.return?.(value) ??
              Promise.resolve({ done: true as const, value: undefined as T })
          ),
        throw: (error?: unknown) =>
          inside(() => iterator.throw?.(error) ?? Promise.reject(error))
      };
    }
  };
}
