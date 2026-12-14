import {
  asSchema,
  convertToModelMessages,
  gateway,
  NoOutputGeneratedError,
  readUIMessageStream,
  stepCountIs,
  streamText,
  wrapLanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type Tool,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk
} from "ai";
import {
  openAISDKOperation,
  type AISDKOperationTrace
} from "../../observability/ai/wrapper/wrap";
import { tracer } from "../../observability/tracing/cloudflare";
import { agentSpanAttributes } from "../../observability/agent-span-attributes";
import { wrapTools } from "../../observability/ai/wrapper/tools";
import * as aiSdk from "ai";
import { createToolCallErrorText } from "./stream-errors";
import { turnAttributes, turnTelemetryV6, turnTelemetryV7 } from "./telemetry";

/** Whether the installed AI SDK takes `telemetry` and `runtimeContext` (v7). */
const USES_AI_SDK_V7_TELEMETRY = "registerTelemetry" in aiSdk;
// Imported from their modules, not "../../lifecycle", which loads
// cloudflare:workers.
import {
  bindLifecycleCapability,
  LifecycleCapability
} from "../../lifecycle/capability";
import { capabilitySchema } from "../../lifecycle/schema";
import {
  REPLAY_ITEM_BYTES,
  ROW_PIECE_UNITS,
  splitPieces
} from "../../internal/platform-limits";
import { Sessions } from "../../sessions/sessions";
import { byteLength } from "../../sessions/sanitize";
import { dropEmptyReleaseStreams } from "../../streams/release-migration";
import { Streams } from "../../streams/streams";
import { isPlatformFailure, isPlatformTransientError } from "../../retries";
import {
  AttemptSupersededError,
  isTaskCancellation,
  isTaskSuspension
} from "../../tasks/replay";
import { Tasks } from "../../tasks/tasks";
// What a request that would end in an assistant message ends in instead
// (a partial reply being continued is a prefill, which some providers
// reject or restart from): the chat module's one message, for every host.
import { CONTINUE_CHECKPOINT_PROMPT } from "../../chat/continue-checkpoint";
import { joinedDeltas } from "../../chat/joined-deltas";
import { classifyProviderError } from "../../chat/provider-errors";
import {
  MAX_FRAMEWORK_METADATA_BYTES,
  MAX_SERIALIZED_BYTES
} from "../../tasks/serialization";
import { hasTable } from "../../lifecycle/schema";
import type {
  TaskJson,
  TaskRecord,
  TaskStatus,
  TaskStep,
  TaskStepAttempt
} from "../../tasks/types";
import {
  createToolsFromClientSchemas,
  type ClientToolSchema
} from "../../chat/client-tools";
import {
  isReplayChunk,
  type StreamChunkData
} from "../../chat/message-builder";
import {
  chatRecoveryGaveUp,
  chatTurnDefinition,
  dropHeldAnswers,
  chatTurnStreamId,
  runningChatTurn,
  CHAT_REQUEST_CONTEXT_KEY,
  chatClientView,
  messageIdsOf,
  STOPPED_METADATA,
  continueRequestsOf,
  type ChatHost,
  type ChatModelCall,
  type ChatTurnInput,
  type ChatTurnResult,
  type InterruptedToolPart,
  type ChatDeps,
  type ChatOrigin,
  isAddOnly,
  chatOriginIn,
  heldTrustIn
} from "../../chat/chat-host";
import type { ChatLane } from "../../chat/chat-functions";
import { frameText } from "../../chat/chat-frames";
import { reconcileMessages } from "../../chat/message-reconciler";
import { GAVE_UP_TEXT_MAX, TURN_NOT_CONTINUED } from "./not-continued";
import { keepStoredReplies } from "../../chat/stored-replies";
import { sendIfOpen } from "../../chat/connection";
import { CHAT_MESSAGE_TYPES } from "../../chat/protocol";
import { recordRecentChatTerminal } from "../../chat/recent-terminals";
import { TaskSettlement } from "../../tasks/settlement";
import {
  ChatStreamStalledError,
  chatStreamStalledMessage,
  iterateWithStallWatchdog
} from "../../chat/stall-watchdog";
import { continuationWaitsOnClient } from "../../chat/before-turn";
import { replyIsRemovedAsEmpty } from "../../chat/repair-transcript";
import { StreamAccumulator } from "../../chat/stream-accumulator";
import {
  truncateOlderMessages,
  truncateOlderToolResults,
  truncationKeepRecent
} from "../../chat/truncate-older-messages";
import type {
  AgentHarness,
  HarnessInput,
  HarnessInputFrom,
  HarnessSession,
  HarnessSessions,
  SessionEvent,
  SessionState,
  SessionWatch,
  ToolAnswer
} from "../../experimental/channels/harness";
import type { CompactResult } from "../../sessions/compaction-helpers";
import type { Session } from "../../sessions/handle";
import {
  CONTEXT_RECORD_KIND,
  CONTEXT_REMINDER_MESSAGE_ID,
  type Context,
  type PreparedTurn
} from "../../context/context";
import type { SearchResult, SessionMessage } from "../../sessions/types";
import type { StreamJson } from "../../streams/types";
import {
  answeredMessage,
  answerToolCall,
  toResponseChunk,
  toTranscriptMessage,
  type ToolCallAnswer
} from "../../experimental/channels/ai-sdk-conversion";
import {
  SessionEvents,
  Watcher,
  type ThinkHarnessListener,
  type PrefixChangeCause,
  type ThinkSessionEvent,
  type ThinkSessionListener
} from "./events";
import { harnessHookRules } from "./extensions/hooks";
import { ExtensionManager, type RemindSection } from "./extensions/manager";
import { contextExtension, optionsExtension, resolve } from "./extensions/own";
import { loadInProcess } from "./extensions/in-process";
import { ReleasedRecords, type OperationInput } from "./records";
import {
  callableBy,
  executeTool,
  isServerTool,
  modelTools,
  toolNeedsApproval,
  type ToolOutcome
} from "./tools";
import type { ToolInvoke } from "./extensions/types";
import {
  beforeLastStep,
  hasContent,
  isToolCallPart,
  lastStep,
  nextAction,
  settledPartial,
  textOf,
  toolNameOf,
  type ToolCallPart,
  isSettled
} from "./turn";
import { cancelledAt } from "./cancelled-at";
import type {
  ThinkTracing,
  ThinkTurnConfig,
  ThinkErrorClass,
  ThinkHarnessOptions,
  ThinkInFlight,
  ThinkInput,
  ThinkOperationInspection,
  ThinkOperationStatus,
  ThinkStreamCallback,
  ThinkOperationResult,
  ThinkPendingApproval,
  ThinkPendingOperation,
  ThinkPromptResponse,
  ThinkReceipt,
  ThinkSessionId,
  ThinkSessionInfo,
  ThinkSubmitOptions,
  ToolRecovery
} from "./types";

/**
 * Thrown by `submit()` when asked to steer a running turn, which
 * ThinkHarness does not support. Submit without `whenBusy` to queue the
 * input behind the running turn instead.
 *
 * @experimental
 */
export class SteerNotSupportedError extends Error {
  /** Stable tag for matching without `instanceof`. */
  readonly _tag = "SteerNotSupportedError" as const;

  /** @param session - The session the submission was for. */
  constructor(readonly session: ThinkSessionId) {
    super(
      'ThinkHarness does not support whenBusy: "steer". Submit without it to queue the input behind the running turn.'
    );
    this.name = "SteerNotSupportedError";
  }
}

/** The root session's id: the Sessions capability's default session. */
export const ROOT_SESSION: ThinkSessionId = "";

/** The Tasks definition every operation is a run of. */
const OPERATION_DEFINITION = "__cf_think_harness_operation";
/**
 * An operation submitted as a submission (internal `submission` option):
 * the same handler and lane, a definition of its own so submissions can be
 * listed and deleted apart from other operations, and kept across a reset.
 */
const SUBMISSION_DEFINITION = "__cf_think_harness_submission";

/** The longest caller's reason kept on an aborted operation's run. */
const MAX_ABORT_REASON = 1024;

/** How an aborted operation ended: withdrawn if its run never started. */
function abortedAs(record: TaskRecord): "withdrawn" | "aborted" {
  return record.attempt === 0 ? "withdrawn" : "aborted";
}

/**
 * The reason a caller gave when it aborted the operation of `record`
 * ({@link ThinkHarness.abort}), or `undefined` when the run was not
 * cancelled, or its reason is the word the harness records by itself for
 * how it ended ({@link abortedAs}). Only `abort` cancels an operation's run.
 */
function callerAbortReason(record: TaskRecord): string | undefined {
  return record.status === "aborted" &&
    record.reason !== undefined &&
    record.reason !== abortedAs(record)
    ? record.reason
    : undefined;
}
const DEFINITIONS = [OPERATION_DEFINITION, SUBMISSION_DEFINITION] as const;
/**
 * The run checkpoint under which the chat-turn definition keeps what a
 * turn stashed for its recovery (`STASH_CHECKPOINT` in `chat/chat-host.ts`).
 */
const CHAT_STASH_CHECKPOINT = "chat:stash";
/**
 * The run metadata key under which the harness records the reply a
 * cancelled operation kept (`{ messageId }`). Not part of the caller's
 * metadata.
 */
const KEPT_REPLY_KEY = "think:kept-reply";

/**
 * The instructions a model call is sent: the session's own, then each
 * stored system message. With none, the session's own as they are.
 */
function withNotes(
  system: string | undefined,
  notes: readonly string[]
): string | undefined {
  return notes.length === 0
    ? system
    : [system, ...notes]
        .filter((text) => text !== undefined && text.length > 0)
        .join("\n\n");
}

/**
 * How many of the newest messages a tab's resent list is matched against
 * for a reply it holds under another id, as Think's reconcile reads.
 */
const RECONCILE_LOOKBACK = 10_001;

/** How many of the newest messages are looked through for a waiting call. */
const WAITING_CALL_WALK = 20;

/**
 * The session value (Sessions config) that records a session the harness
 * knows of: `{ parent?, createdAt }`. Not a `transcript:` key, so a reset
 * keeps it.
 */
const SESSION_KEY = "think-harness:session";
/** The session value holding the client tools its client last declared. */
const CLIENT_TOOLS_KEY = "think-harness:client-tools";
/** A rerun tool call's last look at its turn's progress credit, by call. */
const CREDIT_SEEN_KEY = "tool-credit:";
/** Open operations carried forward from the harness store at a time. */
const CARRY_BATCH = 50;
/** The checkpoint key a placed operation's progress is kept under. */
/** The run checkpoint a released version's progress was carried into. */
const TURN_KEY = "turn";
/** The run checkpoint holding how a placed operation's turn runs. */
const PLACED_KEY = "think:placed";

/** The most a structured output may take, as JSON, inside the run result. */
const MAX_OUTPUT_BYTES = 512 * 1024;

/** How many schema-produced outputs wait in memory for their callers. */
const MAX_OUTPUT_VALUES = 32;
/**
 * How many settled turns of a session keep their run: as many as the ends
 * a chat keeps for a tab that asks late (`RECENT_TERMINALS_MAX`).
 */
const SETTLED_OPERATIONS_KEPT = 16;
/**
 * Runs past that window are looked for at every lane place this divides:
 * a session holds up to one less than this many beyond the window, and a
 * turn at any other place pays nothing for it.
 */
const SETTLED_OPERATIONS_LOOK_EVERY = 16;
/**
 * The turn definition's run checkpoint naming the reply a turn continues,
 * read to rebuild what a turn streamed outside its attempt.
 */
const CHAT_BASE_CHECKPOINT = "chat:base";
/**
 * A run's checkpoint for the chat's request context as it stood before a
 * turn that brought a body of its own ("continue the last turn").
 */
const PINNED_CONTEXT_KEY = "think:pinned-context";
/**
 * A run's checkpoint for what its last model call failed with, as text:
 * what a turn given up after a restart says, when the failure itself is no
 * longer in memory.
 */
const FAILED_WITH_KEY = "think:failed-with";
/** The turn definition's count of stream chunks recovery discarded. */
const CHAT_DISCARDED_CHECKPOINT = "chat:discarded";
const DEFAULT_MAX_STEPS = 10;
const DEFAULT_MAX_ATTEMPTS = 10;
/** Off, as Think's `chatStreamStallTimeoutMs`. */
const DEFAULT_STALL_TIMEOUT_MS = 0;
/** Stream chunks read at a time when rebuilding what a turn streamed. */
const READ_PAGE = 50;

/**
 * A server tool call's step: never retried by Tasks (an interrupted call is
 * reported unless its tool is safe to run again), and never timed out (the
 * longest timer the runtime takes).
 */
const TOOL_STEP = { retries: { limit: 1 }, timeout: 2 ** 31 - 1 } as const;

const INPUT_CUT_OFF_ERROR =
  "The tool call's input was cut off before it was complete, so the tool did not run.";

/** The Sessions annotation that keeps what parked tools called. */
const PARKED_KIND = "think:parked-calls";

/** A tool parked for an approval: the calls it made, and the one waiting. */
type ParkedCall = {
  readonly calls: Readonly<Record<string, ToolOutcome>>;
  readonly pending: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
  };
  /**
   * Calls still running when the tool parked. Each one's outcome is added
   * to `calls` when it settles; one still here when the approval reruns
   * the tool has an unknown outcome.
   */
  readonly inflight?: readonly string[];
  /** This park, among the parks of one call: a late outcome is for it only. */
  readonly generation?: string;
  /**
   * Calls answered as interrupted because they were still running at an
   * earlier park. Each is the same invocation, so its late outcome replaces
   * the interruption in any later park.
   */
  readonly provisional?: readonly string[];
};

/** A submission's attempt, among those running in an isolate. */
function submissionAttemptKey(session: ThinkSessionId, operationId: string) {
  return `${session}\u0000${operationId}`;
}

/** What an attempt's model calls used so far, as its span reports it. */
function tracedTotals(live: LiveRun) {
  const { traced, toolCalls } = live;
  return (
    traced && {
      // In the AI SDK's result shape, which the span's attributes are
      // read from: the sums of every model call, and the calls' count.
      totalUsage: {
        inputTokens: traced.inputTokens,
        outputTokens: traced.outputTokens,
        totalTokens: traced.totalTokens,
        inputTokenDetails: {
          cacheReadTokens: traced.cacheReadTokens,
          cacheWriteTokens: traced.cacheWriteTokens
        },
        outputTokenDetails: { reasoningTokens: traced.reasoningTokens }
      },
      finishReason: traced.finishReason,
      ...(toolCalls !== undefined &&
        toolCalls > 0 && { toolCalls: Array.from({ length: toolCalls }) })
    }
  );
}

/** The token details one model call reported, whichever shape it used. */
function usageDetails(usage: LanguageModelUsage): {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
} {
  // SAFETY: read loosely: the details moved between AI SDK majors.
  const given = usage as {
    inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
    outputTokenDetails?: { reasoningTokens?: number };
    cachedInputTokens?: number;
    reasoningTokens?: number;
  };
  return {
    cacheReadTokens:
      given.inputTokenDetails?.cacheReadTokens ?? given.cachedInputTokens,
    cacheWriteTokens: given.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens:
      given.outputTokenDetails?.reasoningTokens ?? given.reasoningTokens
  };
}

/** What the `invoke`s under one tool call share. */
type InvokeScope = {
  readonly signal: AbortSignal;
  /** Results kept from before a park, by call id. */
  readonly seed: Readonly<Record<string, ToolOutcome>>;
  /** The call an approval was given for: its position, tool and input. */
  readonly approved?: ParkedCall["pending"];
  /** Results this run, by call id. */
  readonly made: Record<string, ToolOutcome>;
  parked?: ParkedCall["pending"];
  /** Aborts the calling tool once it parks. */
  readonly parking: AbortController;
  readonly park: () => void;
  /** Calls still running, which a park waits for before it keeps them. */
  readonly running: Map<string, Promise<unknown>>;
  /** Calls whose outcome was unknown when the approval reran the tool. */
  readonly unknown?: ReadonlySet<string>;
  /** Calls answered as interrupted for now (`ParkedCall.provisional`). */
  readonly provisional: Set<string>;
  /** Each call's outcome as kept, once it settled (none: it reruns). */
  readonly settled: Map<string, ToolOutcome | undefined>;
  /** Where the park kept its calls, once it parked. */
  kept?: {
    readonly session: string;
    readonly messageId: string;
    readonly toolCallId: string;
    readonly generation: string;
  };
};

/** What a call made after its tool parked gets. */
const PARKED_ERROR = "The call is waiting for an approval.";

const INTERRUPTED_TOOL_ERROR =
  "The tool call was interrupted before it finished, because the agent restarted. It may or may not have taken effect.";

/** A call cut short because another call of its tool waited for approval. */
const PARK_CUT_ERROR =
  "The tool call was interrupted before it finished, because another call waited for approval. It may or may not have taken effect.";

/** The operation a session is running in this isolate. */
/** A session's tools, its client's included, and its options' prompt. */
type SessionBuild = {
  readonly tools: ToolSet;
  readonly system: string | undefined;
  readonly remind: readonly RemindSection[];
  readonly allSections: string | undefined;
  /** The client tools the session's client declared, as it declared them. */
  readonly clientTools: readonly ClientToolSchema[];
  /**
   * The names another tool had before a client's tool, or a lent one, took
   * them for this turn, with who runs a call made under each now.
   */
  readonly overrides: Map<string, Override>;
};

/** The operation a session is running in this isolate. */
type LiveRun = {
  /**
   * The reply as this attempt last stored it (what the turn definition
   * handed to be stored): read here at the turn's end instead of read
   * back from storage.
   */
  stored?: UIMessage;
  /** The server tool calls this attempt started running. */
  started?: Set<string>;
  /**
   * What each tool that threw an `Error` in this attempt is reported as to
   * the model, by call (`thrownKey`): the error with its name (`Error: <message>`), as
   * the AI SDK wrote it into the next step of a think 0.24 turn. The
   * stored part keeps the message alone, which a later turn sends.
   */
  thrown?: Map<string, string>;
  /**
   * What tools that finished before a reset returned, by call, when the
   * result was too large for the reply's stream and is read from its step.
   */
  journalled?: Map<string, ToolOutcome>;
  /**
   * The model call the tools running now follow, counted from the
   * operation's first as `onStepFinish` counts: what the tool hooks are
   * told as the call's step.
   */
  hookStep?: number;
  /** The tab the operation runs for, once it was read from its run. */
  origin?: { readonly tab: ChatOrigin | undefined };
  /** Whether the shared chat dispatch submitted the operation. */
  dispatched?: true;
  /** The attempt's operation span: its model calls and tool runs are under it. */
  trace?: AISDKOperationTrace;
  /** Whether the span was described from a model call yet. */
  described?: true;
  /**
   * What `beforeTurn` was last told of this turn: whether its model call
   * continues a reply. Kept in the run's result, for a turn-end report
   * that is made again after a reset.
   */
  continued?: boolean;
  /** What failed the attempt's latest model call, or the attempt itself. */
  failure?: unknown;
  /** What the attempt's model calls used, for the span's totals. */
  traced?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    /** Summed only when a model call reported them. */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    finishReason?: string;
  };
  /** How many tool calls the attempt's model calls made, for the span. */
  toolCalls?: number;
  /** The messages placing this operation stored (its question). */
  placed?: Set<string>;
  /**
   * Whether a call needs approval, decided when its input arrived in the
   * model's stream (the request then went out at once): not asked again
   * when the call's turn to run comes.
   */
  approvals?: Map<string, boolean>;
  /**
   * Answered calls this attempt did not start, because `beforeTurn` failed
   * ahead of them: kept as they are, not reported as interrupted.
   */
  unrun?: Set<string>;
  /**
   * The shared dispatch started this turn to continue a reply a tab
   * answered: `beforeTurn` runs before the answered calls do.
   */
  toolAnswer?: boolean;
  /**
   * The host abandoned this attempt's recovery itself (a turn too stale to
   * recover), which is not the app declining to continue it.
   */
  abandoned?: boolean;
  /**
   * The app answered this attempt's recovery with options that say not to
   * continue: its decline, whatever an earlier attempt failed with.
   */
  declined?: boolean;
  /**
   * The app declined to continue after a failure this run saw itself (a
   * stalled call): the operation ends with that failure, as the tab's
   * request does.
   */
  declinedLive?: boolean;
  readonly operationId: string;
  /** What the turn's stream holds, earlier attempts' chunks included. */
  partial: UIMessageChunk[];
  /**
   * How many of `partial`'s first chunks recovery discarded (`persist:
   * false`): not part of the reply, but still at their stream positions.
   */
  discarded: number;
  /** Whether the turn continues a reply stored before it began. */
  continues: boolean;
  /** The tools this run resolved, which decide which calls are a client's. */
  tools?: ToolSet;
  /**
   * The build placing this attempt made, which the attempt's model loop
   * uses rather than building again.
   */
  built?: SessionBuild;
  /** The reply as the loop holds it: everything streamed so far. */
  reply?: UIMessage;
  /** Whether this run's reasoning is kept from the client and storage. */
  hideReasoning?: boolean;
  /** How many of the reply's parts were stored before this run began. */
  storedParts?: number;
  /** The structured output the last model call parsed, if it asked. */
  output?: TaskJson;
  /** The same output as the schema produced it, for this isolate's caller. */
  outputValue?: unknown;
  /** Settles when the attempt has returned. */
  readonly done: Promise<void>;
};

/** How a placed operation's turn runs. */
type PlacedTurn = {
  readonly trigger: ChatModelCall["trigger"];
  /** The user message the turn answers. */
  readonly questionId?: string;
  /** The participant who started the turn, who runs its client tools. */
  readonly owner?: string;
  /** Whether the turn continues a reply stored before it began. */
  readonly continues: boolean;
  /**
   * The structured output the turn's answer parsed, kept with the
   * placement so a recovery that reuses the saved reply still has it.
   */
  readonly output?: TaskJson;
};

/**
 * An operation's placement, the run's `PLACED_KEY` checkpoint: how its turn
 * runs, or how placing it ended it. Written in the transaction of the
 * transcript write it goes with, so a reset leaves the two in step.
 */
type Placed = PlacedTurn | { readonly ended: OperationOutcome };

/** What one attempt's loop runs with. */
type TurnContext = {
  /** The operation's run: its tool calls are its steps. */
  readonly run: TaskStep;
  readonly session: ThinkSessionId;
  readonly operationId: string;
  readonly built: SessionBuild;
  readonly placed: PlacedTurn;
  readonly live: LiveRun;
};

/**
 * What `beforeTurn` chose for a model call when it ran ahead of it, with
 * the context preparation it was shown, which the call then keeps.
 */
type PreparedAhead = {
  readonly config: ThinkTurnConfig;
  readonly prepared: PreparedTurn | undefined;
};

/** The turn was stopped before its model call was made. */
class StoppedBeforeModelCall extends Error {}

/** A model call's error, as the extensions classified it. */
class ModelCallError extends Error {
  constructor(
    readonly kind: ThinkErrorClass,
    readonly error: unknown
  ) {
    // The cause is where a provider's retry-after is looked for.
    super(errorText(error), { cause: error });
  }
}

/** An operation's input, as its run keeps it. */
type OperationRunInput = {
  readonly input: OperationInput;
  readonly source: "client" | "server";
  /**
   * Set when the run's input was the shared chat dispatch's, not the
   * harness's own: read here from the input in hand, never stored.
   */
  readonly dispatched?: true;
  /** A tab's request body, past its messages (the shared dispatch's). */
  readonly body?: Record<string, unknown>;
  /** A continuation a tool answer started (the shared dispatch's). */
  readonly toolAnswer?: true;
  /**
   * A tab's list that brought nothing new and ends in a question (the
   * shared dispatch's): it is answered again, after this stored message.
   */
  readonly asksAgain?: string;
  /**
   * A tab's list, reconciled against the stored transcript (the shared
   * dispatch's): the replies in it that the transcript lacks are stored with
   * its questions, as Think stores them.
   */
  readonly reconciled?: true;
  /**
   * Stored messages a tab's reconciled list holds in another form (a reply
   * it resent with a tool's output the transcript lacks): written over
   * the stored rows, as Think writes a posted message that differs.
   */
  readonly rewrites?: readonly UIMessage[];
  /**
   * For a turn carried from older code behind other work: the transcript's
   * latest message when it was carried (`""` for none). When the
   * conversation has moved on by the time the turn runs, the turn is not
   * run: it would extend a reply that is not its own.
   */
  readonly carriedAt?: string;
};

/**
 * How an operation's run ended when its handler ended it. The other ends
 * (cancelled, failed, sealed by the memory-limit breaker) are the run's.
 */
type OperationOutcome =
  | {
      readonly status: "done";
      /** The reply's text; left out when it is longer than a result holds. */
      readonly text?: string;
      readonly messageId?: string;
      readonly output?: TaskJson;
      /** The turn's last model call continued a reply. */
      readonly continuation?: true;
    }
  | {
      readonly status: "unanswered";
      readonly reason: string;
      readonly messageId?: string;
      readonly continuation?: true;
      /** See `ThinkOperationResult.gaveUpWith`. */
      readonly gaveUpWith?: string;
    };

/**
 * A released version's progress for an open operation, carried forward
 * into the run's `turn` checkpoint (`#carryForward`) and read once, when
 * the run is placed (`#carryTurn`).
 */
type TurnState = {
  /** The message a new assistant message is a child of. */
  readonly parentId: string | null;
  /** This operation's assistant message, once it has one. */
  readonly messageId: string | null;
  /** The stream of the model call in progress, if one is. */
  readonly streamId: string | null;
  /** Whether the model has to be called before the turn can end. */
  readonly pendingModel: boolean;
  /** Model calls made so far. */
  readonly steps: number;
  /** Interruptions since the turn last made progress. */
  readonly interruptions: number;
  /** Context-overflow retries spent. */
  readonly overflowRetries: number;
  /**
   * Set with the transcript write that ends the turn: a reset before the
   * run settles ends it the same way (`reason` unanswered, else done).
   */
  readonly ended?: { readonly reason?: string };
  /** Tool calls an earlier version started for it and did not finish. */
  readonly started?: string[];
  /**
   * Why an earlier version's memory-limit breaker sealed it: the next
   * attempt finishes it as abandoned, with this reason.
   */
  readonly abandon?: string;
};

/** A durable write: put messages and update operations, in one transaction. */
type Put = (
  message: UIMessage,
  options?: {
    readonly parentId?: string;
    readonly source?: "client" | "server";
  }
) => void;

/**
 * The metadata a submission carried from older storage keeps: all of it,
 * unless it is over what a run's metadata may hold. Then none of it, with a
 * warning: the submission is still carried, where a write that cannot fit
 * would leave it behind at every start.
 */
function carriedMetadata(
  operationId: string,
  metadata: Record<string, TaskJson> | undefined
): Record<string, TaskJson> {
  if (metadata === undefined) return {};
  if (
    new TextEncoder().encode(JSON.stringify(metadata)).byteLength <=
    MAX_FRAMEWORK_METADATA_BYTES
  ) {
    return metadata;
  }
  console.warn(
    `Submission ${operationId} was carried forward without its metadata, which is too large to keep.`
  );
  return {};
}

/**
 * Whether `error` is the AI SDK's refusal of a model response that made no
 * tool call although the step's tool choice required one, for a reply that
 * indeed called nothing. A reply that called another tool than the one it
 * was told to is not kept: that call must not run. The error is told by
 * its name: not every 7.x release has the class.
 */
function keptWithoutRequiredCall(
  error: unknown,
  streamed: readonly UIMessageChunk[]
): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, toolChoice } = error as {
    name?: unknown;
    toolChoice?: { type?: unknown };
  };
  return (
    name === "AI_ToolChoiceViolationError" &&
    (toolChoice?.type === "required" || toolChoice?.type === "tool") &&
    // A call is one whose input arrived whole: the start of one that the
    // model did not finish is not a call, to the SDK or here.
    !streamed.some((chunk) => chunk.type === "tool-input-available")
  );
}

/**
 * The model's own finish reason, which the AI SDK's refusal of a reply
 * that made no required tool call carries. `undefined` for any other error.
 */
function refusedFinish(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, toolChoice, finishReason } = error as {
    name?: unknown;
    toolChoice?: { type?: unknown };
    finishReason?: unknown;
  };
  return name === "AI_ToolChoiceViolationError" &&
    (toolChoice?.type === "required" || toolChoice?.type === "tool") &&
    typeof finishReason === "string"
    ? finishReason
    : undefined;
}

/**
 * The messages a server tool's call is given (its `execute`, its
 * `needsApproval` and the tool hooks): as the AI SDK gives a call the
 * request of the step that made it, the history before the reply, then
 * the reply's steps before the call's own (`earlier`). Both places that
 * decide a call's approval build them here, so they decide alike.
 */
async function toolMessages(
  call: ChatModelCall,
  built: SessionBuild,
  replyId: string,
  earlier: UIMessage | undefined
): Promise<ModelMessage[]> {
  const history = [...call.messages];
  if (history.at(-1)?.id === replyId) history.pop();
  if (earlier) history.push(earlier);
  return convertToModelMessages(history, {
    tools: toolsForResults(built.tools, built.overrides, history),
    ignoreIncompleteToolCalls: true
  });
}

/**
 * A call a person approved that still has no result when the model is
 * asked (it runs elsewhere: a client's tool, approved and not yet
 * answered) is left out of the request like any call still waiting. A
 * request that holds a call without its result is not one a provider
 * accepts.
 */
function withoutApprovedUnrun(message: UIMessage): UIMessage {
  if (message.role !== "assistant") return message;
  const waits = (part: UIMessage["parts"][number]): boolean =>
    isToolCallPart(part) &&
    // A tool its provider runs is run by the request that carries the
    // approval: that one stays.
    part.providerExecuted !== true &&
    part.state === "approval-responded" &&
    part.approval.approved;
  if (!message.parts.some(waits)) return message;
  return {
    ...message,
    parts: message.parts.map((part) =>
      waits(part)
        ? // SAFETY: a call waiting for its result, as it was before it
          // asked for approval.
          ({
            ...part,
            state: "input-available",
            approval: undefined
          } as UIMessage["parts"][number])
        : part
    )
  };
}

/**
 * `model` with every call it makes stopped by `signal` too: the provider's
 * request is aborted when the turn is, beside whatever stops it already
 * (the SDK's own timeouts arrive on the signal it hands the model).
 */
function stoppedBy<Model>(
  given: Model,
  signal: AbortSignal,
  /**
   * Told when the provider's stream is asked for, and when it delivers its
   * `finish` part: a stream that closes without one was cut off.
   */
  seen?: { asked: boolean; finished: boolean }
): Model {
  // A model named by its id is resolved here as the SDK resolves it (the
  // app's default provider, else the gateway), so its call is stopped too.
  const model =
    typeof given === "string"
      ? ((
          (globalThis as { AI_SDK_DEFAULT_PROVIDER?: typeof gateway })
            .AI_SDK_DEFAULT_PROVIDER ?? gateway
        ).languageModel(given) as Model)
      : given;
  if (typeof model !== "object" || model === null) return model;
  return new Proxy(model, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property !== "doStream" && property !== "doGenerate") return value;
      // SAFETY: the provider's call, with the same options and both signals.
      const call = value as (options: Record<string, unknown>) => unknown;
      return (options: Record<string, unknown>) => {
        const given = options.abortSignal;
        const made = call.call(target, {
          ...options,
          abortSignal:
            given instanceof AbortSignal
              ? AbortSignal.any([given, signal])
              : signal
        });
        // A stream the provider keeps open after the stop (one that takes
        // no notice of its signal) is cancelled here: nobody reads it.
        return property === "doStream"
          ? Promise.resolve(made).then((result) =>
              result !== null &&
              typeof result === "object" &&
              (result as { stream?: unknown }).stream instanceof ReadableStream
                ? {
                    ...result,
                    stream: cancelledAt(
                      (result as { stream: ReadableStream<unknown> }).stream,
                      signal,
                      finishNoted(seen)
                    )
                  }
                : result
            )
          : made;
      };
    }
  });
}

/**
 * Notes in `seen` that the provider's stream was asked for, and answers
 * the function that notes its `finish` part as the parts are handed on.
 *
 * An adapter whose response body just ends emits a `finish` part of its
 * own. That is the model's finish only when the adapter does not say it
 * was cut: the current AI SDK 7 adapters report `interrupted`, and
 * `workers-ai-provider` a raw reason `stream-truncated`. Any other finish
 * part is taken as the model's, whatever its reason.
 */
function finishNoted(
  seen: { asked: boolean; finished: boolean } | undefined
): ((part: unknown) => void) | undefined {
  if (!seen) return undefined;
  seen.asked = true;
  return (part) => {
    const given = part as {
      type?: unknown;
      finishReason?: unknown;
    } | null;
    if (given?.type !== "finish") return;
    const reason = given.finishReason as
      | { unified?: unknown; raw?: unknown }
      | string
      | undefined;
    const cut =
      typeof reason === "object" && reason !== null
        ? reason.unified === "interrupted" || reason.raw === "stream-truncated"
        : reason === "interrupted";
    seen.finished = !cut;
  };
}

/** An operation's run id: unique per session and operation id. */
function runIdOf(session: ThinkSessionId, operationId: string): string {
  return JSON.stringify([session, operationId]);
}

/** The session and operation id a run id names. */
/** A session's idempotency key as Tasks stores it: `[session, key]`. */
function keyOf(session: ThinkSessionId, key: string): string {
  return JSON.stringify([session, key]);
}
/**
 * The caller's key from a stored one. A run the shared chat dispatch
 * submitted keeps the dispatch's own key (a continuation's
 * `continue:<reply>`), which no caller gave: it has none.
 */
function callerKeyOf(stored: string): string | undefined {
  if (!stored.startsWith("[")) return undefined;
  try {
    const pair: unknown = JSON.parse(stored);
    return Array.isArray(pair) && typeof pair[1] === "string"
      ? pair[1]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a stored input is the harness's own operation input, rather than
 * the chat-turn input the shared chat dispatch submitted (H2c).
 */
function isOperationRunInput(input: unknown): input is OperationRunInput {
  return (
    input !== null &&
    typeof input === "object" &&
    (input as { readonly input?: unknown }).input !== undefined
  );
}

/**
 * An operation's stored input. A run the shared chat dispatch submitted
 * carries the chat-turn definition's input (a tab's request): its messages
 * are placed as a client's (H2c).
 */
function operationInputOf(input: unknown): OperationRunInput {
  const value = input as Partial<OperationRunInput> & {
    readonly messages?: readonly UIMessage[];
    readonly trigger?: string;
  };
  if (isOperationRunInput(value)) return value;
  const chat = input as {
    readonly body?: unknown;
    readonly trigger?: string;
    readonly mode?: string;
    readonly replyId?: string;
    readonly questionId?: string;
    readonly carriedAt?: unknown;
  };
  const body = chat.body;
  // What the tab asked for, as the harness's own operation kinds: a
  // regeneration, a continuation (after a tool answer the dispatch has
  // applied, or of a cut-off reply), or new messages.
  const operation: OperationInput =
    chat.trigger === "regenerate-message"
      ? {
          kind: "regenerate",
          ...(chat.questionId !== undefined && { messageId: chat.questionId })
        }
      : chat.mode === "continue" ||
          chat.trigger === "tool-answer" ||
          // A tab's list with nothing new is placed as messages: it may
          // ask its last question again.
          (chat.trigger !== "submit-message" &&
            (value.messages ?? []).length === 0)
        ? { kind: "continue" }
        : { kind: "messages", messages: value.messages ?? [] };
  return {
    input: operation,
    dispatched: true,
    // A turn the host started itself is the server's, as on the harness.
    source: chat.trigger === "server" ? "server" : "client",
    ...(chat.trigger === "tool-answer" && { toolAnswer: true as const }),
    ...(typeof chat.carriedAt === "string" && {
      carriedAt: chat.carriedAt
    }),
    ...(body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) && { body: body as Record<string, unknown> })
  };
}

/**
 * The host side of the shared chat dispatch: its key-value store, sockets
 * and observability. `observed` says the host reads the turns' frames
 * itself, so they are made with no tab connected.
 */
type ChatHostDeps = Pick<
  ChatDeps,
  "kv" | "emit" | "transcript" | "heldMessages" | "heldIsWhole" | "span"
> & {
  readonly webSockets?: NonNullable<ChatDeps["webSockets"]> & {
    observed?(): boolean;
  };
};

/**
 * The turn's stop as its tools see it. A stop nobody gave a reason for is
 * recorded by the harness under its own word ("aborted"); a tool is given a
 * plain abort for it, so what it passes on (an agent tool stopping its
 * child) carries no text of the harness's. A caller's reason is passed on.
 */
function stopAsToolsSeeIt(signal: AbortSignal): AbortSignal {
  const own = (reason: unknown) =>
    isTaskCancellation(reason) &&
    (reason.reason === undefined ||
      reason.reason === "aborted" ||
      reason.reason === "withdrawn");
  if (signal.aborted) {
    return own(signal.reason) ? AbortSignal.abort() : signal;
  }
  const controller = new AbortController();
  signal.addEventListener(
    "abort",
    () =>
      own(signal.reason) ? controller.abort() : controller.abort(signal.reason),
    { once: true }
  );
  return controller.signal;
}

/** A session's lane: its operations run one at a time, in order. */
function laneOf(session: ThinkSessionId): string {
  return `think:${session}`;
}

/** A queued operation: accepted, never started. */
function isQueued(record: TaskRecord): boolean {
  return record.status === "pending" && record.attempt === 0;
}

const TERMINAL: readonly TaskStatus[] = [
  "completed",
  "error",
  "aborted",
  "skipped"
];

/**
 * Whether an error ends the attempt rather than the operation: the run was
 * cancelled or superseded, it sleeps, or the platform failed under it.
 */
function endsAttempt(error: unknown, run: TaskStep): boolean {
  return (
    run.signal.aborted ||
    isTaskSuspension(error) ||
    isTaskCancellation(error) ||
    error instanceof AttemptSupersededError ||
    isPlatformFailure(error)
  );
}

/** One tool call of a reply, by its message, its model step and its id. */
function thrownKey(messageId: string, step: number, toolCallId: string) {
  return JSON.stringify([messageId, step, toolCallId]);
}

/**
 * The messages with the error of each tool that threw in this attempt as
 * the model is told it (see `LiveRun.thrown`): that call's part alone, on
 * a copy. A call of the same id in another reply or step keeps its own.
 */
function withThrownErrors(
  messages: UIMessage[],
  thrown: ReadonlyMap<string, string> | undefined
): UIMessage[] {
  if (!thrown || thrown.size === 0) return messages;
  return messages.map((message) => {
    let step = 0;
    let changed = false;
    const parts = message.parts.map((part) => {
      if (part.type === "step-start") step += 1;
      if (!isToolCallPart(part) || part.state !== "output-error") return part;
      const text = thrown.get(thrownKey(message.id, step, part.toolCallId));
      if (text === undefined) return part;
      changed = true;
      return { ...part, errorText: text };
    });
    return changed ? { ...message, parts } : message;
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isToolAnswer(input: ThinkInput): input is ToolAnswer {
  return (
    typeof input === "object" &&
    !Array.isArray(input) &&
    "type" in input &&
    (input.type === "approval" || input.type === "tool-result")
  );
}

function isUIMessage(input: ThinkInput): input is UIMessage {
  return (
    typeof input === "object" &&
    !Array.isArray(input) &&
    "role" in input &&
    "parts" in input
  );
}

/**
 * The participant whose client runs a message's client tools, from the
 * message metadata the turn that wrote it started with.
 */
function ownerOf(metadata: unknown): string | undefined {
  return isRecord(metadata) && typeof metadata.owner === "string"
    ? metadata.owner
    : undefined;
}

function harnessInputMessage(input: HarnessInput, id: string): UIMessage {
  return {
    id: input.messageId ?? id,
    role: "user",
    parts: input.parts.map((part) =>
      part.type === "text"
        ? { type: "text", text: part.text }
        : {
            type: "file",
            mediaType: part.mediaType,
            url: part.url,
            ...(part.filename !== undefined && { filename: part.filename })
          }
    )
  };
}

/** The stored form of an input. */
function operationInput(
  input: ThinkInput,
  operationId: string,
  autoContinue: boolean
): OperationInput {
  if (typeof input === "string") {
    return {
      kind: "messages",
      messages: [
        {
          id: operationId,
          role: "user",
          parts: [{ type: "text", text: input }]
        }
      ]
    };
  }
  if (Array.isArray(input)) {
    // SAFETY: the only array a ThinkInput can be is readonly UIMessage[].
    return { kind: "messages", messages: input as readonly UIMessage[] };
  }
  if (isToolAnswer(input)) {
    const { from, ...answer } = input;
    return {
      kind: "answer",
      answer,
      autoContinue,
      ...(from && { from: from.participantId })
    };
  }
  if (isUIMessage(input)) return { kind: "messages", messages: [input] };
  // SAFETY: the remaining ThinkInput is the shared HarnessInput.
  const harnessInput = input as HarnessInput & HarnessInputFrom;
  return {
    kind: "messages",
    messages: [harnessInputMessage(harnessInput, operationId)],
    ...(harnessInput.from && { owner: harnessInput.from.participantId })
  };
}

function toolCallAnswer(answer: ToolAnswer): ToolCallAnswer {
  return answer.type === "approval"
    ? {
        type: "approval-response",
        approvalId: answer.approvalId,
        approved: answer.approved,
        ...(answer.reason !== undefined && { reason: answer.reason })
      }
    : {
        type: "tool-result",
        toolCallId: answer.toolCallId,
        result: answer.result
      };
}

/** Replace one tool call part of a message. */
function withToolPart(
  message: UIMessage,
  toolCallId: string,
  update: (part: ToolCallPart) => ToolCallPart
): UIMessage {
  return {
    ...message,
    parts: message.parts.map((part) =>
      isToolCallPart(part) && part.toolCallId === toolCallId
        ? update(part)
        : part
    )
  };
}

function withOutcome(part: ToolCallPart, outcome: ToolOutcome): ToolCallPart {
  // SAFETY: the new state is set with exactly the fields it requires.
  return (
    outcome.ok
      ? {
          ...part,
          state: "output-available",
          output: outcome.output,
          preliminary: undefined
        }
      : { ...part, state: "output-error", errorText: outcome.errorText }
  ) as ToolCallPart;
}

/**
 * A message with every server tool call it left open (waiting to run, or
 * approved) failed with `reason`.
 */
function settleOpenCalls(
  message: UIMessage,
  reason: string,
  /** Answered calls the turn did not start: left as they are. */
  unrun?: ReadonlySet<string>
): UIMessage {
  let settled = message;
  for (const part of lastStep(message)) {
    if (
      isToolCallPart(part) &&
      !part.providerExecuted &&
      !unrun?.has(part.toolCallId) &&
      (part.state === "input-available" || part.state === "approval-responded")
    ) {
      settled = withToolPart(settled, part.toolCallId, (call) =>
        withOutcome(call, { ok: false, errorText: reason })
      );
    }
  }
  return settled;
}

/**
 * `message` continued by a model call's chunks, built as the turn
 * definition builds the reply it stores.
 */
async function continued(
  message: UIMessage | undefined,
  chunks: readonly UIMessageChunk[]
): Promise<UIMessage | undefined> {
  let last = message;
  for await (const snapshot of readUIMessageStream({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        // Only the last snapshot is kept, and the reader copies the whole
        // message for each chunk it reads: a run of deltas goes in as one.
        for (const chunk of joinedDeltas(chunks)) controller.enqueue(chunk);
        controller.close();
      }
    }),
    ...(message && { message })
  })) {
    last = snapshot;
  }
  return last;
}

/** The reply id a turn's stream starts with, if it has started. */
function replyIdOf(chunks: readonly UIMessageChunk[]): string | undefined {
  const start = chunks.find((chunk) => chunk.type === "start");
  return start?.type === "start" ? start.messageId : undefined;
}

/**
 * What a call's park keeps of its outcome: all of it, unless the park cut
 * it short. Then a tool safe to rerun runs again (nothing kept), and any
 * other is interrupted, since what it did is unknown.
 */
function keptOutcome(
  outcome: ToolOutcome,
  scope: InvokeScope,
  tool: Tool,
  toolCallId: string,
  call: string
): KeptOutcome | undefined {
  // A call the parked one was made under is suspended by it, not cut short:
  // it runs again on the approved path, its finished calls answered.
  if (isAncestorOf(toolCallId, scope.parked?.toolCallId)) return undefined;
  if (outcome.ok || !scope.parking.signal.aborted) return { ...outcome, call };
  return toolRecovery(tool) === "rerun"
    ? undefined
    : { ok: false, errorText: PARK_CUT_ERROR, call };
}

/** An outcome as a park or a step keeps it: with the call it was for. */
type KeptOutcome = ToolOutcome & {
  /** The call's tool and input (`callKey`). */
  readonly call?: string;
};

/** The outcome a script is given, without what it was kept with. */
function givenOutcome(kept: KeptOutcome): ToolOutcome {
  const { call: _call, ...outcome } = kept;
  return outcome as ToolOutcome;
}

/** Whether call `of` was made under `call`, by its path. */
function isAncestorOf(call: string, of: string | undefined): boolean {
  return of !== undefined && of.startsWith(`${call}/`);
}

/**
 * Which call an outcome was for: its tool and the SHA-256 of its input as
 * canonical JSON (keys sorted), so the same input in another key order is
 * the same call, and two inputs never share one by chance.
 */
async function callKey(toolName: string, input: unknown): Promise<string> {
  let text: string;
  try {
    text = canonicalJson(asJson(input));
  } catch {
    text = "unserializable";
  }
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  );
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `${toolName}#${hex}`;
}

/** JSON with every object's keys in order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A call made where the run before made another: not run, not answered. */
const DIVERGED_CALL_ERROR =
  "This call was not run: the tool made its calls in a different order than the run before, and the call it made here then was another one.";

/** A short digest of a value's JSON (FNV-1a), to tell two inputs apart. */
function digestOf(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** A value as JSON round-trips it; `undefined` stays itself. */
function asJson(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function asUIMessages(messages: readonly SessionMessage[]): UIMessage[] {
  // SAFETY: every message in a ThinkHarness session was written by the
  // harness from a UIMessage, and Sessions returns what was written.
  return messages as unknown as UIMessage[];
}

function asUIMessage(message: SessionMessage): UIMessage {
  // SAFETY: as for asUIMessages, one message at a time.
  return message as unknown as UIMessage;
}

function asSessionMessage(message: UIMessage): SessionMessage {
  // SAFETY: SessionMessage is the structural subset of UIMessage that
  // Sessions reads; a UIMessage is accepted as is.
  return message as unknown as SessionMessage;
}

/**
 * Think's agent loop hosted in a Durable Object, behind the same small
 * harness interface as `PiHarness`: `harness.prompt()`, `harness.sessions`,
 * `harness.session(id)`. It implements the shared `AgentHarness`
 * interface, so a Channels host can serve its sessions.
 *
 * Transcripts live in a Sessions capability and in-flight model output in
 * a Streams capability. Operations are runs on a Tasks capability the
 * harness composes, one lane per session, so a session's operations run
 * one at a time in the order they were submitted. The harness runs every
 * server tool call itself, as a step of its operation's run, so after an
 * eviction it knows exactly which call was cut short and applies that
 * tool's recovery policy. Each step of a turn reads only durable state, so
 * the run's next attempt continues where the last write left off.
 *
 * @experimental The API may change between releases.
 */
export class ThinkHarness<TOOLS extends ToolSet = ToolSet>
  extends LifecycleCapability
  implements AgentHarness
{
  /** Every session in this object. */
  readonly sessions: ThinkSessions;
  readonly #options: ThinkHarnessOptions<TOOLS>;
  readonly #events = new SessionEvents();
  /**
   * Per session, how history was rewritten since its last model call, for
   * that call's `prefix-changed` event. The next call removes the entry;
   * each holds at most three operations.
   */
  readonly #rewrites = new Map<
    ThinkSessionId,
    Set<"compaction" | "edit" | "delete">
  >();
  readonly #live = new Map<ThinkSessionId, LiveRun>();
  /**
   * Each running operation's truncation cutoff: the transcript index its
   * first model call cut at, and the id of the message there. Recomputed
   * when that message moved (a compaction) and after a reset; removed when
   * the operation ends. Nothing is stored.
   */
  readonly #cutoffs = new Map<
    string,
    { readonly index: number; readonly firstKeptId: string | undefined }
  >();
  readonly #configured = new Set<ThinkSessionId>();
  /** Each session's context, from the `context` option, built on first use. */
  readonly #contexts = new Map<ThinkSessionId, Context | undefined>();
  /**
   * The latest text of each extension remind section, per context, which
   * its block reads. Keyed by the context object, so a context made anew
   * (after a reset) gets its blocks again, and the entry goes with it.
   */
  readonly #remindTexts = new WeakMap<Context, Map<string, string>>();
  /**
   * What builds each session's tools and prompt, and receives the hooks:
   * the session context's tools, then the options.
   */
  readonly #extensions = new ExtensionManager(harnessHookRules);
  /**
   * The operations: one run each, on the harness's own Tasks unless the
   * host gave it one (`options.tasks`).
   */
  readonly #tasks: Tasks;
  /**
   * In-flight model output, on a Streams instance the harness composes: its
   * own tables, apart from any Streams the host has.
   */
  readonly #streams: Streams;
  /**
   * The default Streams over the shared tables, bound only to move a
   * stream an earlier version left there (`#adoptStream`).
   */
  #sharedStreams: Streams | undefined;
  /**
   * The transcripts. The harness writes every message, and its operations
   * point at them, so it owns the Sessions capability too; a second one
   * writing the same tables would leave this one's caches stale. A
   * session's branches, search and compaction are on `ThinkSession`.
   */
  readonly #sessions: Sessions;
  #bound = false;
  /**
   * Messages the harness is writing, per session, by id, so the change feed
   * skips their events (the harness emits its own) without also skipping a
   * direct write that lands meanwhile.
   */
  readonly #ownMessages = new Map<ThinkSessionId, Map<string, number>>();
  /** Clears of the harness's own in progress, per session. */
  readonly #ownClears = new Map<ThinkSessionId, number>();

  /**
   * @param options - The model, tools and hooks.
   */
  constructor(options: ThinkHarnessOptions<TOOLS>) {
    super("think-harness");
    this.#options = options;
    const shipped = options.extensions ?? [];
    for (const { name, extension } of shipped.filter((e) => !e.after)) {
      this.#extensions.load(name, loadInProcess(name, extension));
    }
    this.#extensions.load(
      "context",
      loadInProcess(
        "context",
        contextExtension((session) => this.#context(session))
      )
    );
    this.#extensions.load(
      "options",
      loadInProcess("options", optionsExtension(options))
    );
    for (const { name, extension } of shipped.filter((e) => e.after)) {
      this.#extensions.load(name, loadInProcess(name, extension));
    }
    this.#sessions = new Sessions({
      ...(options.reservedMetadataKeys && {
        reservedMetadataKeys: options.reservedMetadataKeys
      })
    });
    this.sessions = new ThinkSessions(this);
    this.#tasks =
      options.tasks ?? this.compose(new Tasks({ name: this.composedName }));
    this.#streams = this.compose(
      new Streams({ name: this.composedName, maxChunkBytes: REPLAY_ITEM_BYTES })
    );
    for (const definition of DEFINITIONS) {
      this.#tasks.register(
        definition,
        // SAFETY: every run of these definitions was accepted by `enqueue`
        // or carried forward by `onStart`, both with an OperationRunInput.
        (input, run) =>
          this.#attempting(run.id, async () => {
            // A tab's request through the shared chat dispatch declares its
            // client tools in the request, as `enqueue`'s option does.
            const clientTools = (input as { readonly clientTools?: unknown })
              .clientTools;
            if (isOperationRunInput(input)) {
              // A server turn takes the tools the chat's request context
              // holds, as a host turn does: the ones the last taken answer
              // or request declared (H2c). None is kept after a clear.
              if (
                input.source === "server" &&
                run.checkpoint.get(PLACED_KEY) === undefined
              ) {
                await this.#declareClientTools(
                  this.#operationOf(run.id)[0],
                  undefined,
                  run.id
                );
              }
              return definition === SUBMISSION_DEFINITION
                ? this.#asSubmission(run, () => this.#operate(input, run))
                : this.#operate(input, run);
            }
            const session = this.#operationOf(run.id)[0];
            // Once, when the request is placed (a later attempt has them):
            // a tab's request runs with exactly the tools it sent; a
            // continuation or a server turn with the ones the chat's request
            // context holds, which a taken answer updates and a clear drops.
            // A request stopped while it waited never runs: it stores its
            // question and ends, and leaves the tools as they were.
            const stoppedEarly =
              (
                this.#tasks.peek(run.id)?.metadata?.[STOPPED_METADATA.key] as
                  | Record<string, unknown>
                  | undefined
              )?.[STOPPED_METADATA.field] === true;
            if (run.checkpoint.get(PLACED_KEY) === undefined && !stoppedEarly) {
              const trigger = (input as { readonly trigger?: unknown }).trigger;
              const fromTab =
                trigger === "submit-message" ||
                trigger === "regenerate-message";
              await this.#declareClientTools(
                session,
                fromTab ? (clientTools ?? []) : undefined,
                run.id
              );
            }
            // A regeneration answers the last question in the tab's list
            // again. One the transcript does not hold is a new question.
            const asked = input as {
              readonly trigger?: unknown;
              readonly questionId?: unknown;
            };
            const stored = operationInputOf(
              asked.trigger === "regenerate-message" &&
                typeof asked.questionId === "string" &&
                !(await this.#handle(session).getMessage(asked.questionId))
                ? { ...(input as object), trigger: "submit-message" }
                : input
            );
            if (stored.input.kind !== "messages") {
              return this.#operate(stored, run);
            }
            // A tab's list is reconciled against the stored transcript, as
            // Think's and AIChatAgent's are: a reply it holds under another id
            // (an optimistic copy) or a stale copy beside its echoed row is
            // the stored one, and only what the session lacks is placed.
            const handle = this.#handle(session);
            // The request holds only what differed from the transcript when
            // it arrived. The replies the tab sent as stored are put back for
            // the matching, so each stored row is matched by its own copy
            // first, as when Think reconciles the tab's whole list.
            const sent = this.#options.repliesSentWith?.(
              this.#operationOf(run.id)[1]
            );
            const given = new Set(stored.input.messages.map((m) => m.id));
            const echoed: UIMessage[] = [];
            // They are read only for a request that holds a reply to match:
            // one that brings user messages alone (nearly every turn) has
            // none, and the turn then costs the same however long the
            // tab's list is.
            const matches = stored.input.messages.some(
              (message) => message.role === "assistant"
            );
            for (const id of matches ? (sent ?? []) : []) {
              if (given.has(id)) continue;
              const row = await handle.getMessage(id);
              if (row?.role === "assistant") echoed.push(asUIMessage(row));
            }
            const incoming = [...echoed, ...stored.input.messages];
            const history = await this.#storedForReconcile(
              session,
              incoming,
              echoed
            );
            const reconciled = keepStoredReplies(
              reconcileMessages(incoming, history),
              history
            );
            const known = await this.storedIds(
              session,
              reconciled.map((message) => message.id)
            );
            const fresh = reconciled.filter(
              (message) => !known.has(message.id)
            );
            // A message the transcript holds that the tab sent in another
            // form is written as the tab sent it, as on Think (the stored
            // copy already won where it covers the tab's). Its metadata stays
            // the stored row's: that is the server's.
            const storedById = new Map(history.map((row) => [row.id, row]));
            // A message a readonly connection brought changes no stored
            // message, even one stored after it arrived (a reply that was
            // streaming then): it makes no rewrite.
            const runMetadata = this.#tasks.peek(run.id)?.metadata;
            const rewrites = reconciled.flatMap((sent) => {
              const row = storedById.get(sent.id);
              if (
                row === undefined ||
                row === sent ||
                isAddOnly(input, runMetadata, sent.id)
              ) {
                return [];
              }
              // The stored message stands. What it takes from the tab's copy
              // is the outcome of a call it still holds open (a tool's output
              // the transcript lacks). A call it has settled keeps its stored
              // outcome, and its text is not the tab's to change: a tab that
              // missed an approval resends the reply as it last saw it.
              const answered = new Map(
                sent.parts.flatMap((part) =>
                  isToolCallPart(part) && isSettled(part)
                    ? [[part.toolCallId, part] as const]
                    : []
                )
              );
              // A user message is the tab's own: an edit of it is saved, as
              // Think saves a posted message that differs.
              const message =
                row.role === "user"
                  ? sent
                  : {
                      ...sent,
                      parts: row.parts.map((part) =>
                        isToolCallPart(part) && !isSettled(part)
                          ? (answered.get(part.toolCallId) ?? part)
                          : part
                      )
                    };
              return JSON.stringify(row.parts) !== JSON.stringify(message.parts)
                ? [
                    {
                      ...message,
                      ...(row.metadata !== undefined
                        ? { metadata: row.metadata }
                        : { metadata: undefined })
                    } as UIMessage
                  ]
                : [];
            });
            // A list that brings nothing new and ends in a question asks it
            // again, as Think does: the reply follows what the transcript
            // already holds.
            const leaf = (await handle.getLatestLeaf()) ?? undefined;
            // The dispatch drops from the request what the transcript holds
            // word for word, so a question resent as stored arrives as an
            // empty list: the question the dispatch named says it was there.
            const question = asked.questionId;
            const endsInQuestion =
              stored.input.messages.length > 0
                ? stored.input.messages.at(-1)?.role === "user"
                : typeof question === "string" &&
                  (await handle.getMessage(question))?.role === "user";
            return this.#operate(
              {
                ...stored,
                input: { ...stored.input, messages: fresh },
                reconciled: true,
                ...(rewrites.length > 0 && { rewrites }),
                ...(fresh.length === 0 &&
                  leaf !== undefined &&
                  endsInQuestion && { asksAgain: leaf.id })
              },
              run
            );
          }),
        {
          onStatus: (record) => this.#onStatus(record),
          // The terminal report of a run that ended outside its handler (an
          // abort, the memory-limit breaker) finishes it from its progress.
          keepCheckpoint: true,
          // The user's messages, which the transcript holds.
          dropInput: true,
          // Of a session's settled turns only the most recent few keep
          // their run, for a caller that waits on one just after it ended
          // and for a request delivered twice. A submission stays until
          // it is deleted, and an agent-tool turn's run stays for its
          // parent.
          ...(definition === OPERATION_DEFINITION && {
            keepSettled: {
              count: SETTLED_OPERATIONS_KEPT,
              every: SETTLED_OPERATIONS_LOOK_EVERY,
              spareMetadataKey: "agentTool"
            }
          })
        }
      );
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Start the transcripts and streams, and carry forward what a released
   * version kept in the harness store.
   */
  override async onStart(): Promise<void> {
    this.#bindOwned();
    await this.#sessions.onStart();
    await this.lifecycle.schema.migrate({
      version: 1,
      steps: { 1: () => this.#carryReleased() }
    });
    await this.#ensureSession(ROOT_SESSION);
  }

  /**
   * Move what a released version kept in the harness store into Tasks and
   * Sessions, then drop the store's tables. Idempotent, as a schema step
   * must be: a reset part way runs it again.
   */
  async #carryReleased(): Promise<void> {
    const released = ReleasedRecords.open(
      this.lifecycle.storage,
      this.lifecycle.routes.source !== undefined
    );
    if (!released) return;
    await this.#carryForward(released);
    for (let offset = 0; ; offset += CARRY_BATCH) {
      const sessions = released.sessions(offset, CARRY_BATCH);
      for (const session of sessions) {
        // The Sessions handle, not `#handle`: carrying a session forward is
        // not the host's first use of it, so `configureSession` waits.
        const handle = this.#sessions.session(session.id);
        await handle.internal_setConfig(
          SESSION_KEY,
          sessionValue(session.parent, session.createdAt)
        );
        if (session.clientTools.length > 0) {
          await handle.internal_setConfig(
            CLIENT_TOOLS_KEY,
            JSON.stringify(session.clientTools)
          );
        }
      }
      if (sessions.length < CARRY_BATCH) break;
    }
    released.drop();
  }

  /**
   * Make each open operation a released version left in the store a run,
   * in the order it was submitted: a queued one waits its turn, a running
   * one is interrupted and runs again from its progress. Settled ones are
   * dropped: their answers are in the transcript.
   */
  async #carryForward(store: ReleasedRecords): Promise<void> {
    // In batches, each forgotten once its runs are written, so a long
    // queue is never held in memory whole.
    for (;;) {
      const left = store.leftOperations(CARRY_BATCH);
      if (left.length === 0) break;
      for (const op of left) {
        const {
          session,
          operationId,
          input,
          source,
          status,
          abandonReason,
          startedToolCalls,
          createdAt,
          ...progress
        } = op;
        const runId = runIdOf(session, operationId);
        const state: TurnState = {
          ...progress,
          ...(abandonReason !== null && { abandon: abandonReason }),
          ...(startedToolCalls.length > 0 && { started: startedToolCalls })
        };
        await this.#tasks.importRun({
          runId,
          definition: OPERATION_DEFINITION,
          status: status === "running" ? "running" : "pending",
          attempt: status === "running" ? 1 : 0,
          // SAFETY: as for enqueue's input.
          input: { input, source } as unknown as TaskJson,
          lane: laneOf(session),
          createdAt,
          ...(status === "running" && {
            startedAt: createdAt,
            checkpoint: { [TURN_KEY]: state }
          })
        });
      }
      store.dropOperations(left);
    }
  }

  /** Record a session, unless the harness knows it already. */
  async #ensureSession(id: ThinkSessionId, parent?: ThinkSessionId) {
    const handle = this.#handle(id);
    if ((await handle.internal_config(SESSION_KEY)) !== null) return;
    await handle.internal_setConfig(
      SESSION_KEY,
      sessionValue(parent, Date.now())
    );
  }

  // ── The harness interface ────────────────────────────────────────────────

  /**
   * A handle on one session. No I/O until you call it.
   *
   * @param id - The session. Default: the root session.
   */
  session(id: ThinkSessionId = ROOT_SESSION): ThinkSession {
    return new ThinkSession(this, id);
  }

  /** Submit to the root session and wait for the answer. */
  prompt(
    input: ThinkInput,
    options: ThinkSubmitOptions = {}
  ): Promise<ThinkPromptResponse> {
    return this.session().prompt(input, options);
  }

  /** Durably submit to the root session. Resolves before the model runs. */
  submit(
    input: ThinkInput,
    options: ThinkSubmitOptions = {}
  ): Promise<ThinkReceipt> {
    return this.session().submit(input, options);
  }

  /** Operations not settled yet, oldest first, in one session or all. */
  async pending(session?: ThinkSessionId): Promise<ThinkPendingOperation[]> {
    await this.lifecycle.ready();
    return this.#open(session).map((record) => {
      const [id, operationId] = this.#operationOf(record.runId);
      return {
        operationId,
        session: id,
        status: isQueued(record) ? "queued" : "running"
      };
    });
  }

  // ── Used by ThinkSession and ThinkSessions ───────────────────────────────

  /** @internal */
  async enqueue(
    session: ThinkSessionId,
    input: OperationInput,
    options: ThinkSubmitOptions
  ): Promise<ThinkReceipt> {
    // The shared harness interface lets a caller ask to steer. Refuse it
    // rather than queue it as a follow-up, which is not what was asked.
    const whenBusy: unknown = options.whenBusy;
    if (whenBusy === "steer") throw new SteerNotSupportedError(session);
    await this.lifecycle.ready();
    // A key names an operation in its own session only.
    // An empty key is no key, as on Think.
    const key = options.idempotencyKey
      ? keyOf(session, options.idempotencyKey)
      : undefined;
    const byKey =
      key === undefined ? undefined : this.#tasks.peekByIdempotencyKey(key);
    const operationId = options.operationId ?? crypto.randomUUID();
    // One lookup: the run that carries the operation, or the name a new
    // one takes.
    const { found, named } = this.#lookup(session, operationId);
    const runId = found?.runId ?? this.#newRunId(session, operationId);
    // The row under that id, as a read of it gives: also one that is not
    // this operation's.
    const byId = found ?? named;
    if (
      (byKey && byKey.runId !== runId) ||
      (key !== undefined &&
        byId?.idempotencyKey !== undefined &&
        byId.idempotencyKey !== key)
    ) {
      throw new Error(
        "operationId and idempotencyKey refer to different operations"
      );
    }
    await this.#ensureSession(session);
    if (options.clientTools !== undefined) {
      await this.#handle(session).internal_setConfig(
        CLIENT_TOOLS_KEY,
        JSON.stringify(options.clientTools)
      );
    }
    const stored: OperationRunInput = {
      input,
      source: options.source ?? "server",
      ...(options.body !== undefined && { body: options.body })
    };
    const receipt = await this.#tasks.run(
      options.submission ? SUBMISSION_DEFINITION : OPERATION_DEFINITION,
      // SAFETY: an OperationRunInput is plain JSON: UI messages and tool
      // answers as clients send them.
      stored as unknown as TaskJson,
      {
        runId,
        lane: laneOf(session),
        // An existing run is found by its id; a key it was not given
        // would not match its row.
        ...(key !== undefined && !byId && { idempotencyKey: key }),
        ...(options.metadata !== undefined && { metadata: options.metadata }),
        // A submission is accepted first and runs from the alarm, as on
        // Think: its caller gets it back `pending`.
        ...(options.submission && { start: "alarm" as const })
      }
    );
    // Two first submissions of one key can race past the checks above;
    // Tasks dedupes them, and its receipt names the operation that won.
    return {
      operationId: this.#operationOf(receipt.runId)[1],
      session,
      accepted: receipt.accepted
    };
  }

  /**
   * The host's descriptor of a call asked for approval, as the stored call
   * and the approval request carry it. Neither field when there is none.
   */
  #describedApproval(toolCallId: string): {
    stored: { descriptor?: unknown };
    sent: { approvalDescriptor?: unknown };
  } {
    const descriptor = this.#options.approvalDescriptor?.(toolCallId);
    return descriptor === undefined
      ? { stored: {}, sent: {} }
      : { stored: { descriptor }, sent: { approvalDescriptor: descriptor } };
  }

  /** @internal The operation an idempotency key started in a session. */
  async keyedOperation(
    session: ThinkSessionId,
    idempotencyKey: string
  ): Promise<string | undefined> {
    await this.lifecycle.ready();
    const record = this.#tasks.peekByIdempotencyKey(
      keyOf(session, idempotencyKey)
    );
    return record && this.#operationOf(record.runId)[1];
  }

  /**
   * @internal Write a chat turn its host was running under older code as
   * this harness's operation, cut off: its next attempt answers the latest
   * question again, or continues a reply stored after it, and asks
   * `onRecovery` first, with `stash` as its `recoveryData`. Once: an
   * operation already under `operationId` is left alone.
   *
   * @returns False when the operation exists.
   */
  async importInterruptedTurn(
    session: ThinkSessionId,
    turn: {
      readonly operationId: string;
      /** What the turn had stashed for its recovery. */
      readonly stash?: TaskJson;
      readonly createdAt: number;
      readonly startedAt?: number;
      /** The turn is a submission's: its key and metadata. */
      readonly submission?: {
        readonly idempotencyKey?: string;
        readonly metadata?: Record<string, TaskJson>;
      };
      /**
       * The run is named by `operationId` itself, as the shared chat
       * dispatch names its runs (an agent-tool turn's `agent-tool:<runId>`),
       * with this metadata.
       */
      readonly dispatched?: { readonly metadata?: Record<string, TaskJson> };
    }
  ): Promise<boolean> {
    await this.lifecycle.ready();
    await this.#ensureSession(session);
    // Checked before the read below: nothing may run in between.
    const busy =
      this.#tasks.peekList({
        definition: DEFINITIONS,
        lane: laneOf(session),
        status: ["pending", "running"],
        results: false,
        limit: 1
      }).length > 0;
    // Behind other work, the turn notes where the conversation stood.
    const carriedAt = busy
      ? ((await this.#handle(session).getLatestLeaf())?.id ?? "")
      : undefined;
    const stored: OperationRunInput = {
      input: { kind: "continue" },
      source: "server",
      ...(carriedAt !== undefined && { carriedAt })
    };
    const runId = turn.dispatched
      ? turn.operationId
      : this.#runIdFor(session, turn.operationId);
    const imported = await this.#tasks.importRun({
      runId,
      definition: turn.submission
        ? SUBMISSION_DEFINITION
        : OPERATION_DEFINITION,
      ...(turn.submission?.idempotencyKey !== undefined && {
        idempotencyKey: keyOf(session, turn.submission.idempotencyKey)
      }),
      ...(turn.submission?.metadata !== undefined && {
        metadata: carriedMetadata(turn.operationId, turn.submission.metadata)
      }),
      // Running: Tasks runs it again as an attempt after an interruption.
      // Behind another operation of the session (a turn carried after its
      // host started), it waits its turn as a run waiting to be tried
      // again: a run written as running there would never be taken up.
      status: busy ? "pending" : "running",
      attempt: 1,
      // A dispatch run's input is the turn definition's: a server turn that
      // continues, in this session.
      // SAFETY: as for enqueue's input.
      input: (turn.dispatched
        ? {
            trigger: "server",
            session,
            ...(carriedAt !== undefined && { carriedAt })
          }
        : stored) as unknown as TaskJson,
      ...(turn.dispatched?.metadata !== undefined && {
        metadata: turn.dispatched.metadata,
        // Kept after it settles, as an agent-tool turn's run is.
        retain: true
      }),
      lane: laneOf(session),
      createdAt: turn.createdAt,
      startedAt: turn.startedAt ?? turn.createdAt,
      ...(turn.stash !== undefined &&
        turn.stash !== null && {
          checkpoint: { [CHAT_STASH_CHECKPOINT]: turn.stash }
        })
    });
    if (!imported) return false;
    // The turn's stream, open and empty, as an attempt that was cut off
    // before its first chunk leaves it: the definition asks `onRecovery`
    // only for a turn whose stream an earlier attempt opened.
    await this.#streams.open(chatTurnStreamId(runId), { tag: runId });
    return true;
  }

  /**
   * @internal Write a submission its host kept in older storage of its own
   * as this harness's run, once: an operation already under `operationId`
   * is left alone. A `queued` one runs in its turn on the session's lane.
   *
   * @returns False when the operation exists.
   */
  async importSubmission(
    session: ThinkSessionId,
    submission: {
      readonly operationId: string;
      readonly state: "queued" | "done" | "failed" | "aborted";
      readonly messages: readonly UIMessage[];
      readonly idempotencyKey?: string;
      readonly metadata?: Record<string, TaskJson>;
      readonly createdAt: number;
      readonly startedAt?: number;
      readonly settledAt?: number;
      /** A failed one's error; an aborted one's reason. */
      readonly reason?: string;
      /** The reply it stored, or the partial it kept. */
      readonly messageId?: string;
    }
  ): Promise<boolean> {
    await this.lifecycle.ready();
    await this.#ensureSession(session);
    const { state, messageId } = submission;
    const stored: OperationRunInput = {
      input: { kind: "messages", messages: [...submission.messages] },
      source: "server"
    };
    const outcome: OperationOutcome | undefined =
      state === "done"
        ? { status: "done", text: "", ...(messageId && { messageId }) }
        : undefined;
    const metadata: Record<string, TaskJson> = {
      ...carriedMetadata(submission.operationId, submission.metadata),
      ...(state !== "done" &&
        state !== "queued" &&
        messageId && { [KEPT_REPLY_KEY]: { messageId } })
    };
    return this.#tasks.importRun({
      runId: this.#runIdFor(session, submission.operationId),
      definition: SUBMISSION_DEFINITION,
      status:
        state === "queued"
          ? "pending"
          : state === "done"
            ? "completed"
            : state === "failed"
              ? "error"
              : "aborted",
      // An aborted one had started: it is reported aborted, not withdrawn.
      attempt: state === "queued" ? 0 : 1,
      // SAFETY: as for enqueue's input.
      input: stored as unknown as TaskJson,
      ...(Object.keys(metadata).length > 0 && { metadata }),
      ...(submission.idempotencyKey !== undefined && {
        idempotencyKey: keyOf(session, submission.idempotencyKey)
      }),
      lane: laneOf(session),
      ...(submission.reason !== undefined && { error: submission.reason }),
      // SAFETY: an OperationOutcome is plain JSON.
      ...(outcome && { result: outcome as unknown as TaskJson }),
      createdAt: submission.createdAt,
      ...(submission.startedAt !== undefined && {
        startedAt: submission.startedAt
      }),
      ...(submission.settledAt !== undefined && {
        settledAt: submission.settledAt
      })
    });
  }

  /**
   * @internal A session's submissions (operations submitted with the
   * internal `submission` option), newest first unless asked: at most
   * `limit`, each read with its result, as `inspect` reads one.
   */
  async submissions(
    session: ThinkSessionId,
    options: {
      status?: readonly TaskStatus[];
      order?: "oldest" | "newest";
      /**
       * Only submissions after this one in `order`: a page's last, as the
       * page returned it, so it holds even after that one is deleted.
       */
      after?: { readonly operationId: string; readonly createdAt: number };
      limit: number;
    }
  ): Promise<ThinkOperationInspection[]> {
    await this.lifecycle.ready();
    const after = options.after;
    return Promise.all(
      this.#tasks
        .peekList({
          definition: SUBMISSION_DEFINITION,
          lane: laneOf(session),
          ...(options.status && { status: options.status }),
          order: options.order ?? "newest",
          ...(after && {
            after: {
              createdAt: after.createdAt,
              runId: this.#runIdFor(session, after.operationId)
            }
          }),
          limit: options.limit
        })
        .map((record) => this.#withText(this.#inspection(record)))
    );
  }

  /**
   * @internal Delete one settled submission. False when there is none by
   * that id, or it is still open.
   */
  async deleteSubmission(
    session: ThinkSessionId,
    operationId: string
  ): Promise<boolean> {
    await this.lifecycle.ready();
    const record = this.#recordFor(session, operationId);
    if (
      !record ||
      record.definition !== SUBMISSION_DEFINITION ||
      !TERMINAL.includes(record.status)
    ) {
      return false;
    }
    return this.#tasks.deleteRun(record.runId);
  }

  /**
   * @internal Stop one operation, or everything open in a session.
   *
   * @param reason - The caller's reason, kept as the cancelled run's reason
   *   and reported as the operation's `abortReason`. Without one the run
   *   records `"withdrawn"` (it had not started) or `"aborted"`.
   */
  async abort(
    session: ThinkSessionId,
    operationId?: string,
    reason?: string
  ): Promise<boolean> {
    await this.lifecycle.ready();
    const targets =
      operationId === undefined
        ? this.#open(session)
        : [this.#recordFor(session, operationId)].filter(
            (record): record is TaskRecord =>
              record !== undefined && !TERMINAL.includes(record.status)
          );
    // A stop of everything also drops the continuation a tab's answer
    // asked for (while its reply streams, or for a batch a sibling has yet
    // to answer, with no turn running), as the shared dispatch's stop of
    // every turn does: it is told, and does not start.
    if (operationId === undefined) {
      const wanted = continueRequestsOf({
        streams: this.#streams,
        kv: this.lifecycle.storage.kv
      });
      if (wanted.size > 0) {
        wanted.clear();
        this.#chatHosts.get(session)?.emit?.("chat:continuation:dropped", {
          requestId: null,
          reason: "stopped"
        });
      }
    }
    if (targets.length === 0) return false;
    // The running turn's span ends here, cancelled, before anything of the
    // stop is awaited: a wrapped `streamText` call ends its span the
    // moment it is aborted, and a span ended later than the request that
    // owns it reaches an exporter with its name alone.
    const running = this.#live.get(session);
    if (
      running?.trace &&
      targets.some(
        (record) => this.#operationOf(record.runId)[1] === running.operationId
      )
    ) {
      const trace = running.trace;
      trace.run(() =>
        trace.fail(
          new DOMException("The operation was aborted.", "AbortError"),
          tracedTotals(running)
        )
      );
    }
    // Held while the cancelled runs finish, so the next operation starts
    // after the partial answer of the one before it is in the transcript.
    const lane = laneOf(session);
    this.#tasks.holdLane(lane);
    const cutOff = targets.filter((record) => !isQueued(record));
    const continuations = () =>
      this.#tasks
        .peekList({ definition: DEFINITIONS, lane, status: ["pending"] })
        .filter((queued) => queued.idempotencyKey?.startsWith("continue:"));
    // The continuations that wait behind a turn this stop cuts off, as the
    // stop arrives. An answer that arrives after it, while the stopped turn
    // is still ending, is a new action: its continuation runs.
    const waiting = new Set(
      cutOff.length > 0 ? continuations().map((queued) => queued.runId) : []
    );
    try {
      for (const record of targets) {
        await this.#tasks.cancel(
          record.runId,
          reason === undefined
            ? isQueued(record)
              ? "withdrawn"
              : "aborted"
            : reason.slice(0, MAX_ABORT_REASON)
        );
        // A tool answer's continuation stopped before it started is told
        // as dropped, as the shared dispatch's stop tells it.
        if (
          isQueued(record) &&
          record.idempotencyKey?.startsWith("continue:")
        ) {
          this.#chatHosts.get(session)?.emit?.("chat:continuation:dropped", {
            requestId: this.#operationOf(record.runId)[1],
            reason: "stopped"
          });
        }
      }
      // Stop means stop: the continuation a tool answer asked for while a
      // stopped reply streamed waits behind it, and does not run. The lane
      // is held, so it has not started.
      // So does one an answer queued behind a running turn that was
      // stopped (an answer that arrived while a continuation ran).
      for (const queued of continuations()) {
        if (
          waiting.has(queued.runId) ||
          // An answer that joined a stopped reply's stream, whenever its
          // continuation was accepted.
          cutOff.some(
            (record) => queued.idempotencyKey === `continue:${record.runId}`
          )
        ) {
          await this.#tasks.cancel(queued.runId, "withdrawn");
          this.#chatHosts.get(session)?.emit?.("chat:continuation:dropped", {
            requestId: this.#operationOf(queued.runId)[1],
            reason: "stopped"
          });
        }
      }
    } finally {
      await this.#tasks.releaseLane(lane);
    }
    return true;
  }

  /**
   * @internal Whether an attempt of `operationId` runs in this isolate. A
   * run a reset cut is still recorded as running until it is woken, with
   * no attempt here to end it: a stop of one is the chat dispatch's.
   */
  attemptRuns(session: ThinkSessionId, operationId: string): boolean {
    // From memory only: an attempt is noted as its handler is entered,
    // before it places or prepares anything.
    for (const [id, operation] of this.#attempts.values()) {
      if (id === session && operation === operationId) return true;
    }
    return false;
  }

  /** The attempts whose handler runs in this isolate, by run. */
  readonly #attempts = new Map<string, [ThinkSessionId, string]>();

  async #attempting<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const noted = this.#operationOf(runId);
    this.#attempts.set(runId, noted);
    try {
      return await work();
    } finally {
      if (this.#attempts.get(runId) === noted) this.#attempts.delete(runId);
    }
  }

  /**
   * @internal The operation of `session` whose reply the caller runs
   * inside, while that operation's run is in progress here (until it has
   * left, a cancelled one included). Work an earlier operation left
   * running (its context outlives it) is inside nothing.
   */
  insideOperation(session: ThinkSessionId): string | undefined {
    const runId = runningChatTurn();
    if (runId === undefined) return undefined;
    const [id, operationId] = this.#operationOf(runId);
    return id === session &&
      this.#live.get(session)?.operationId === operationId
      ? operationId
      : undefined;
  }

  /**
   * @internal The tab (the run's `chat` metadata, which the shared dispatch
   * sets for a tab's request and for a tool answer's continuation) whose
   * operation of `session` the caller runs inside, read synchronously.
   */
  originOf(session: ThinkSessionId): ChatOrigin | undefined {
    if (this.insideOperation(session) === undefined) return undefined;
    const runId = runningChatTurn();
    if (runId === undefined) return undefined;
    // Read once per operation: a run's origin does not change, and every
    // tool call and hook of the turn asks for it.
    const live = this.#live.get(session);
    if (!live) return chatOriginIn(this.#tasks.peek(runId)?.metadata);
    if (live.origin === undefined) {
      live.origin = { tab: chatOriginIn(this.#tasks.peek(runId)?.metadata) };
    }
    return live.origin.tab;
  }

  /** @internal The tab the shared dispatch started an operation for. */
  originOfOperation(
    session: ThinkSessionId,
    operationId: string
  ): string | undefined {
    return originIn(this.#recordFor(session, operationId));
  }

  /** @internal Wait for an operation to settle. */
  async wait(
    session: ThinkSessionId,
    operationId: string,
    signal?: AbortSignal
  ): Promise<ThinkOperationResult> {
    await this.lifecycle.ready();
    signal?.throwIfAborted();
    const record = await this.#tasks.wait(
      this.#runIdFor(session, operationId),
      {
        ...(signal && { signal })
      }
    );
    signal?.throwIfAborted();
    return record
      ? this.#withText(this.#result(record))
      : { operationId, session, status: "unanswered", reason: "not_found" };
  }

  /**
   * @internal Wait for an operation to settle, and return it as it settled,
   * with what its run records: for the harness-backed Think's
   * `waitForSubmission`, whose submission may be deleted by the time the
   * wait resolves (the app's terminal hook may delete it).
   */
  async settled(
    session: ThinkSessionId,
    operationId: string,
    signal?: AbortSignal
  ): Promise<ThinkOperationInspection | undefined> {
    await this.lifecycle.ready();
    signal?.throwIfAborted();
    const record = await this.#tasks.wait(
      this.#runIdFor(session, operationId),
      {
        ...(signal && { signal })
      }
    );
    signal?.throwIfAborted();
    return record ? this.#withText(this.#inspection(record)) : undefined;
  }

  /** @internal */
  async inspect(
    session: ThinkSessionId,
    operationId: string
  ): Promise<ThinkOperationStatus | undefined> {
    await this.lifecycle.ready();
    const record = this.#recordFor(session, operationId);
    return record && this.#withText(this.#status(record));
  }

  /**
   * @internal When an operation's turn last stored something of its reply
   * (a chunk, a step, a tool's result): the newest entry of its stream.
   * Undefined when its turn has no stream, or one that holds nothing (a
   * stream is opened before anything is stored in it, and one made for a
   * turn carried over an upgrade is opened then).
   */
  async lastActivity(
    session: ThinkSessionId,
    operationId: string
  ): Promise<number | undefined> {
    await this.lifecycle.ready();
    const record = this.#recordFor(session, operationId);
    if (!record) return undefined;
    const stream = await this.#streams.status(chatTurnStreamId(record.runId));
    return stream && stream.cursor > 0 ? stream.updatedAt : undefined;
  }

  /**
   * @internal An operation's status with its run's times, key and
   * metadata, for the harness-backed Think's submissions.
   */
  async inspection(
    session: ThinkSessionId,
    operationId: string
  ): Promise<ThinkOperationInspection | undefined> {
    await this.lifecycle.ready();
    const record = this.#recordFor(session, operationId);
    return record && this.#withText(this.#inspection(record));
  }

  /**
   * The run that carries operation `operationId` of `session`: the
   * harness's own (`runIdOf`), or the one the shared chat dispatch named by
   * its request id, which is the operation's id then.
   */
  #runIdFor(session: ThinkSessionId, operationId: string): string {
    return (
      this.#recordFor(session, operationId)?.runId ??
      this.#newRunId(session, operationId)
    );
  }

  /**
   * The name a new run takes. In the root session, when a host serves it
   * through the shared chat dispatch, a run is named by the operation id
   * alone, as the dispatch names a tab's request: a turn's frames name it
   * by its run, and a tab knows a turn by the request id the host reports.
   * Any other session's runs keep the session in their name, which is what
   * says whose they are; the dispatch's own runs there say it in their
   * metadata.
   */
  #newRunId(session: ThinkSessionId, operationId: string): string {
    return session === ROOT_SESSION && this.#chatHosts.has(session)
      ? operationId
      : runIdOf(session, operationId);
  }

  /** That run's record, in one read when it is the harness's own. */
  #recordFor(
    session: ThinkSessionId,
    operationId: string
  ): TaskRecord | undefined {
    return this.#lookup(session, operationId).found;
  }

  /**
   * The run that carries the operation (`found`), and whatever run is
   * stored under the name a new run of it would take (`named`): the same
   * row when found under that name, and otherwise a row that is not this
   * operation's (another session's, another definition's), which a new run
   * would still collide with.
   */
  #lookup(
    session: ThinkSessionId,
    operationId: string
  ): { found?: TaskRecord; named?: TaskRecord } {
    const matches = (record: TaskRecord | undefined) =>
      record &&
      (DEFINITIONS as readonly string[]).includes(record.definition) &&
      this.#operationOf(operationId)[0] === session
        ? record
        : undefined;
    // The name its session's runs take is tried first: one read for the
    // run that is there, which is nearly every lookup.
    if (session === ROOT_SESSION && this.#chatHosts.has(session)) {
      const raw = this.#tasks.peek(operationId);
      const found = matches(raw);
      if (found) return { found, named: found };
      const own = this.#tasks.peek(runIdOf(session, operationId));
      return {
        ...(own && { found: own }),
        ...(raw && { named: raw })
      };
    }
    const own = this.#tasks.peek(runIdOf(session, operationId));
    if (own) return { found: own, named: own };
    const found = matches(this.#tasks.peek(operationId));
    return { ...(found && { found }) };
  }

  /**
   * The chat's request context as stored, read once for a run being
   * placed: its client tools and its body come from the same row. A host
   * that is not on the shared chat dispatch has none, and reads nothing.
   */
  async #requestContext(
    session: ThinkSessionId,
    runId: string
  ): Promise<string | null> {
    if (!this.#chatHosts.has(session)) return null;
    const read = this.#contextRead;
    this.#contextRead = undefined;
    if (read?.runId === runId) return read.context;
    return this.#storedRequestContext(session);
  }

  /**
   * The chat's request context: the stored one, else one this isolate was
   * handed that is too large to store.
   */
  async #storedRequestContext(session: ThinkSessionId): Promise<string | null> {
    return (
      (await this.#handle(session).internal_config(CHAT_REQUEST_CONTEXT_KEY)) ??
      this.#unstoredContexts.get(session) ??
      null
    );
  }

  /** Request contexts over the row budget, for this isolate only. */
  readonly #unstoredContexts = new Map<ThinkSessionId, string>();
  /** The client tools such a context declares, for the session's builds. */
  readonly #unstoredTools = new Map<ThinkSessionId, string>();

  /** Whether `context` is the one this isolate holds unstored. */
  #unstored(session: ThinkSessionId, context: string | null): boolean {
    return context !== null && this.#unstoredContexts.get(session) === context;
  }

  /**
   * @internal Keep a request context that is too large to store, for this
   * isolate: a turn the server starts here still runs with its client tools
   * and body, as Think keeps a context it read from an earlier release.
   * A stored context, once there is one, is read first.
   */
  keepRequestContext(session: ThinkSessionId, context: string): void {
    this.#unstoredContexts.set(session, context);
  }

  /** The context a run's placement just read, for that run's body. */
  #contextRead: { runId: string; context: string | null } | undefined;

  /** The body of the chat's last request, from its request context. */
  async #requestBody(
    session: ThinkSessionId,
    runId: string
  ): Promise<Record<string, unknown> | undefined> {
    const context = await this.#requestContext(session, runId);
    if (!context) return undefined;
    try {
      const body = (JSON.parse(context) as { readonly body?: unknown }).body;
      return body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** A run's status. */
  /**
   * The session and operation id a run names. The harness's own runs are
   * named by runIdOf; a run the shared chat dispatch submitted is named by
   * its request id, and its input names the session (the root when none).
   */
  #operationOf(runId: string): [ThinkSessionId, string] {
    const known = this.#operations.get(runId);
    if (known) return known;
    const named = this.#operationNamed(runId);
    // Kept while its run's input is there: what a run names never changes.
    if (named.read) {
      if (this.#operations.size >= 1024) this.#operations.clear();
      this.#operations.set(runId, named.operation);
    }
    return named.operation;
  }

  /** The runs an attempt of which started in this isolate. In memory. */
  readonly #attemptedHere = new Set<string>();
  /**
   * Operations whose model call was cut in this isolate (it stalled, or
   * failed in a way worth another try) and whose next attempt has not
   * started: that attempt tells the caller it was cut. A context overflow
   * that made room is not one: the turn goes on inside itself.
   */
  readonly #cut = new Set<string>();

  /**
   * By run: what the operation's last model call failed with in this
   * isolate, while its turn is still to end. A turn that is then given up
   * carries that failure beside its reason. A call that stalled, or one
   * that finished, has no such failure.
   */
  readonly #failedWith = new Map<string, unknown>();

  /** What each run names, once read (a read of the run's input each). */
  readonly #operations = new Map<string, [ThinkSessionId, string]>();

  #operationNamed(runId: string): {
    operation: [ThinkSessionId, string];
    read: boolean;
  } {
    const input = this.#tasks.inputOf(runId);
    const read = input !== undefined;
    const operation = ((): [ThinkSessionId, string] => {
      if (input !== undefined && !isOperationRunInput(input)) {
        const session = (input as { readonly session?: unknown }).session;
        return [typeof session === "string" ? session : "", runId];
      }
      // The harness names its own runs with runIdOf, a JSON pair. A run whose
      // row is gone is read by its name: a dispatch run's is its request id.
      try {
        const pair: unknown = JSON.parse(runId);
        if (
          Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string"
        ) {
          return [pair[0], pair[1]];
        }
      } catch {
        // Not a pair: a request id.
      }
      // A dispatch run whose input is gone (it settled and is kept) still
      // says whose it is in its metadata, when not the root's.
      const chat = this.#tasks.peek(runId)?.metadata?.chat as
        | { readonly session?: unknown }
        | undefined;
      return [typeof chat?.session === "string" ? chat.session : "", runId];
    })();
    return { operation, read };
  }

  #status(record: TaskRecord): ThinkOperationStatus {
    const [session, operationId] = this.#operationOf(record.runId);
    return TERMINAL.includes(record.status)
      ? this.#result(record)
      : {
          operationId,
          session,
          status: isQueued(record) ? "queued" : "running"
        };
  }

  /** A run's status, with its times, key and metadata. */
  #inspection(record: TaskRecord): ThinkOperationInspection {
    const { [KEPT_REPLY_KEY]: kept, ...metadata } = record.metadata ?? {};
    const keptId =
      kept && typeof kept === "object" && !Array.isArray(kept)
        ? (kept as { messageId?: unknown }).messageId
        : undefined;
    const status = this.#status(record);
    return {
      ...status,
      ...(typeof keptId === "string" &&
        !("messageId" in status && status.messageId) && { messageId: keptId }),
      createdAt: record.createdAt,
      ...(record.startedAt !== undefined && { startedAt: record.startedAt }),
      ...(record.settledAt !== undefined && { settledAt: record.settledAt }),
      ...(record.idempotencyKey !== undefined && {
        idempotencyKey: callerKeyOf(record.idempotencyKey)
      }),
      ...(record.metadata !== undefined &&
        Object.keys(metadata).length > 0 && { metadata }),
      ...(callerAbortReason(record) !== undefined && {
        abortReason: callerAbortReason(record)
      })
    };
  }

  /** @internal The active transcript of a session. */
  async messages(session: ThinkSessionId): Promise<UIMessage[]> {
    return asUIMessages(await this.#handle(session).getHistory());
  }

  /**
   * @internal Whether an operation's own turn has placed what it brought
   * (written its messages to the transcript). Read before a cancel, which
   * clears the run's checkpoint.
   */
  async placed(session: ThinkSessionId, operationId: string): Promise<boolean> {
    await this.lifecycle.ready();
    return (
      this.#tasks.checkpointOf<Placed>(
        this.#runIdFor(session, operationId),
        PLACED_KEY
      ) !== undefined
    );
  }

  /** @internal The ids of the messages an operation submitted, if any. */
  async submittedMessageIds(
    session: ThinkSessionId,
    operationId: string
  ): Promise<string[]> {
    await this.lifecycle.ready();
    const stored = this.#tasks.inputOf<OperationRunInput>(
      this.#runIdFor(session, operationId)
    );
    return stored?.input.kind === "messages"
      ? stored.input.messages.map((message) => message.id)
      : [];
  }

  /**
   * A tab's request through the shared chat dispatch that placing ended
   * (its turn never runs, so it frames nothing): its tab is told it ended,
   * as the turn's own end would tell it, and the end is kept for a resume.
   */
  #endUnrunChatTurn(runId: string, ended: OperationOutcome): void {
    const webSockets = this.#chatHosts.get(
      this.#operationOf(runId)[0]
    )?.webSockets;
    if (!webSockets || isOperationRunInput(this.#tasks.inputOf(runId))) {
      return;
    }
    const metadata = this.#tasks.peek(runId)?.metadata;
    const origin = (metadata?.chat as { origin?: unknown } | undefined)?.origin;
    const messageIds = messageIdsOf(metadata);
    const reason = ended.status === "unanswered" ? ended.reason : undefined;
    const outcome =
      ended.status === "done"
        ? "completed"
        : reason === "aborted"
          ? "aborted"
          : reason === "withdrawn" ||
              reason === "not_waiting" ||
              reason === "not_found" ||
              reason === "empty"
            ? "skipped"
            : "error";
    const frame = {
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: runId,
      body: outcome === "error" ? (reason ?? "") : "",
      done: true,
      outcome,
      ...(outcome === "error" && { error: true }),
      ...(messageIds && { messageIds })
    };
    recordRecentChatTerminal(this.lifecycle.storage.kv, frame);
    const text = frameText(frame as { type: string });
    if (text === undefined) return;
    for (const connection of webSockets.getConnections()) {
      if (origin === undefined || connection.id === origin) {
        sendIfOpen(connection, text);
      }
    }
  }

  /**
   * The client tools a session's next turn runs with, as a turn through the
   * shared chat dispatch declares them: `tools` (a tab's request sends its
   * own), or the ones the chat's request context holds (which a taken
   * answer updates and a clear drops). A context that declares none keeps
   * the ones the session has.
   *
   * They are kept under the session's own key, the one `enqueue`'s
   * `clientTools` writes and a released session's are carried into: a turn
   * builds from that key whichever way it was asked for. Written only when
   * they differ.
   */
  async #declareClientTools(
    session: ThinkSessionId,
    tools?: unknown,
    runId?: string
  ): Promise<void> {
    const handle = this.#handle(session);
    const given = tools;
    let context: string | null = null;
    if (tools === undefined) {
      if (!this.#chatHosts.has(session)) return;
      context = await this.#storedRequestContext(session);
      if (runId !== undefined) this.#contextRead = { runId, context };
      tools = context
        ? (JSON.parse(context) as { readonly clientTools?: unknown })
            .clientTools
        : undefined;
    }
    if (!Array.isArray(tools)) return;
    // From a context this isolate holds unstored: not written either, so
    // a restart runs without them, as it runs without that context.
    if (given === undefined && this.#unstored(session, context)) {
      this.#unstoredTools.set(session, JSON.stringify(tools));
      return;
    }
    // A newer declaration (a tab's request, or a stored context) ends it.
    this.#unstoredContexts.delete(session);
    this.#unstoredTools.delete(session);
    const declared = JSON.stringify(tools);
    const kept = await handle.internal_config(CLIENT_TOOLS_KEY);
    if ((kept ?? "[]") !== declared) {
      await handle.internal_setConfig(CLIENT_TOOLS_KEY, declared);
    }
  }

  /**
   * How many times in a row a rerun tool call was cut off with no progress
   * credited to its turn in between, counting up to this attempt. A host
   * credits the turn while a sub-agent the call waits on streams (the
   * run's `chat.progressCredit`). A credit since the last cut-off starts
   * the count again, as Think's attempt cap does on forward progress. What
   * was credited before the first cut-off is where the count starts from,
   * not progress: as on Think, only growth between recoveries counts.
   */
  #cutOffWithoutProgress(
    run: TaskStep,
    toolCallId: string,
    attempt: number
  ): number {
    const credit = (
      this.#tasks.peek(run.id)?.metadata?.chat as
        | { progressCredit?: unknown }
        | undefined
    )?.progressCredit;
    const now = typeof credit === "number" ? credit : 0;
    const key = `${CREDIT_SEEN_KEY}${toolCallId}`;
    const seen = run.checkpoint.get<{ credit: number; attempt: number }>(key);
    if (!seen) {
      run.checkpoint.set(key, { credit: now, attempt: 0 });
      return attempt - 1;
    }
    if (now > seen.credit) {
      // Progress since the last cut-off: the attempts before this one are
      // not counted against the call.
      run.checkpoint.set(key, { credit: now, attempt: attempt - 1 });
      return 0;
    }
    return attempt - 1 - seen.attempt;
  }

  /**
   * The host the shared chat dispatch runs for, by the session it serves,
   * once it has (H2c). In memory: the host names itself at each start.
   */
  readonly #chatHosts = new Map<ThinkSessionId, ChatHostDeps>();

  /**
   * The sessions whose observers still hear of a running turn's own
   * messages while a host frames it (`chatDeps`' `heard`).
   */
  readonly #heardSessions = new Set<ThinkSessionId>();

  /**
   * @internal Whether a stored message is the running turn's own question
   * or reply in a session a host serves through the shared chat dispatch:
   * the turn's own lists carry it to the tabs, so whoever sends tabs the
   * transcript on a `message` event leaves it out.
   */
  framedByTurn(session: ThinkSessionId, messageId: string): boolean {
    const live = this.#live.get(session);
    return (
      this.#chatHosts.has(session) &&
      live !== undefined &&
      (live.placed?.has(messageId) === true || live.reply?.id === messageId)
    );
  }

  /** Tools lent to one operation, by run: in memory, gone with a reset. */
  readonly #lentTools = new Map<string, ToolSet>();

  /**
   * What each running `chat()` call still has to tell its caller, by
   * operation: awaited before the operation's turn-end hook. In memory.
   */
  readonly #chatDeliveries = new Map<string, () => Promise<void>>();

  /** @internal A `chat()` call's pending callbacks, while it runs. */
  trackChatDelivery(
    session: ThinkSessionId,
    operationId: string,
    pending: (() => Promise<void>) | undefined
  ): void {
    const key = runIdOf(session, operationId);
    if (pending) this.#chatDeliveries.set(key, pending);
    else this.#chatDeliveries.delete(key);
  }

  /**
   * @internal Lend an operation tools for its turn only (a caller's client
   * tools with the function that runs them, as Think's `chat()` takes).
   * Nothing is stored: after a reset the turn recovers without them, and a
   * call one of them left open is settled as any interrupted tool's is.
   * `undefined` takes them back.
   */
  lendTools(
    session: ThinkSessionId,
    operationId: string,
    tools: ToolSet | undefined
  ): void {
    const runId = this.#runIdFor(session, operationId);
    if (tools) this.#lentTools.set(runId, tools);
    else this.#lentTools.delete(runId);
  }

  /**
   * @internal The list a session's tabs are sent: `messages` (the stored
   * transcript), then the messages its waiting requests hold, named in
   * `queuedMessageIds`, as Think's tabs are sent them. One read of the
   * waiting runs.
   */
  chatClientView<TMessage extends { id: string }>(
    session: ThinkSessionId,
    messages: readonly TMessage[]
  ): { messages: TMessage[]; queuedMessageIds?: string[] } {
    return chatClientView(this.#tasks, OPERATION_DEFINITION, session, messages);
  }

  /**
   * @internal The shared chat dispatch's lane for a session's operations
   * (H2c): a tab's request runs as one of them, in the session's lane.
   */
  chatLane(session: ThinkSessionId): ChatLane {
    return {
      definition: OPERATION_DEFINITION,
      lane: laneOf(session),
      // Think's documented shape under `merge`: every overlapping user
      // message stays in the conversation, and one turn answers them all.
      merged: "each"
    };
  }

  /**
   * @internal Whether the chat module may take the messages a host holds
   * in memory for the stored chat (the chat module's `heldTrustIn`, for
   * this harness's chat): a host that has just read the whole stored path
   * into its list sets it.
   */
  heldTrust(): { trusted: boolean; epoch: number } {
    return heldTrustIn(this.#streams);
  }

  /**
   * @internal What the shared chat dispatch reads and writes for a session
   * (H2c): the harness's own Tasks, Streams and Sessions, with the host's
   * key-value store, sockets and observability.
   */
  chatDeps(
    session: ThinkSessionId,
    host: ChatHostDeps,
    /**
     * Whether the session's observers are still told of a running turn's
     * own question and reply (a `message` event each). Think's shell
     * follows the session's change feed instead and passes nothing.
     */
    heard = false
  ): ChatDeps {
    // The host that dispatches a session's tabs' frames is the one that
    // session's turns frame to.
    this.#chatHosts.set(session, host);
    if (heard) this.#heardSessions.add(session);
    else this.#heardSessions.delete(session);
    return {
      tasks: this.#tasks,
      streams: this.#streams,
      sessions: this.#sessions,
      session,
      ...host
    };
  }

  /**
   * @internal A chat clear through the shared dispatch (H2c): the client
   * tools a tab declared go with the transcript, as the chat's request
   * context does.
   */
  async forgetClientTools(session: ThinkSessionId): Promise<void> {
    this.#unstoredContexts.delete(session);
    this.#unstoredTools.delete(session);
    await this.#handle(session).internal_setConfig(CLIENT_TOOLS_KEY, "[]");
  }

  /**
   * @internal The messages a session stores under `ids`, each read by its
   * id: for a caller that needs a few named messages, not the transcript.
   */
  async storedMessages(
    session: ThinkSessionId,
    ids: readonly string[]
  ): Promise<Map<string, UIMessage>> {
    const handle = this.#handle(session);
    const stored = new Map<string, UIMessage>();
    for (const id of ids) {
      const row = await handle.getMessage(id);
      if (row) stored.set(id, asUIMessage(row));
    }
    return stored;
  }

  /** @internal Which of `ids` a session already stores (key probes). */
  async storedIds(
    session: ThinkSessionId,
    ids: readonly string[]
  ): Promise<Set<string>> {
    return this.#handle(session).internal_existingIds(ids);
  }

  /**
   * The stored rows a tab's list is reconciled against, without reading
   * the whole transcript: each incoming message's own row, read by id, and
   * for a reply the transcript does not hold under its id (an optimistic
   * copy) the stored replies it could be, looked for newest-first within
   * `RECONCILE_LOOKBACK` messages of the latest. A list with no such reply
   * costs its point reads only.
   */
  async #storedForReconcile(
    session: ThinkSessionId,
    incoming: readonly UIMessage[],
    read: readonly UIMessage[]
  ): Promise<UIMessage[]> {
    const handle = this.#handle(session);
    const byId = new Map(read.map((message) => [message.id, message]));
    const unmatched: UIMessage[] = [];
    for (const message of incoming) {
      if (byId.has(message.id)) continue;
      const row = await handle.getMessage(message.id);
      if (row) byId.set(message.id, asUIMessage(row));
      else if (message.role === "assistant") unmatched.push(message);
    }
    const older = [...byId.values()];
    if (unmatched.length === 0) return older;
    // Each such reply keeps its `k` oldest candidates (`k` = how many
    // replies are unmatched): the reconciler then picks the oldest
    // unclaimed row as it would over the whole range, holding at most k²
    // messages. A row found by id is not a candidate again.
    const found = unmatched.map(
      () => [] as Array<{ at: number; message: UIMessage }>
    );
    let at = 0;
    for await (const row of handle.history({ newestFirst: true })) {
      if (++at > RECONCILE_LOOKBACK) break;
      if (byId.has(row.id) || row.role !== "assistant") continue;
      const candidate = asUIMessage(row);
      unmatched.forEach((reply, index) => {
        const [paired] = reconcileMessages([reply], [candidate]);
        if (paired?.id !== candidate.id) return;
        found[index].push({ at, message: candidate });
        if (found[index].length > unmatched.length) found[index].shift();
      });
    }
    const candidates = new Map<string, { at: number; message: UIMessage }>();
    for (const entry of found.flat()) candidates.set(entry.message.id, entry);
    return [
      ...[...candidates.values()]
        .sort((a, b) => b.at - a.at)
        .map((entry) => entry.message),
      ...older
    ];
  }

  /**
   * @internal The tool calls of a session's latest reply that wait for
   * approval: only the latest reply can, since a turn after it settled
   * them.
   */
  async pendingApprovals(
    session: ThinkSessionId
  ): Promise<ThinkPendingApproval[]> {
    const leaf = await this.#handle(session).getLatestLeaf();
    if (leaf?.role !== "assistant") return [];
    const parts = asUIMessage(leaf).parts;
    // A tool parked for a call inside it (`<callId>/<n>`): the call that
    // waits is the one to decide, so it is listed by its own tool and input.
    const parked = parts.some(
      (part) =>
        isToolCallPart(part) &&
        part.state === "approval-requested" &&
        part.approval.id.includes("/")
    )
      ? await this.#parkedCalls(session, leaf.id)
      : {};
    return parts.flatMap((part) => {
      if (!isToolCallPart(part) || part.state !== "approval-requested") {
        return [];
      }
      const pending = Object.hasOwn(parked, part.toolCallId)
        ? parked[part.toolCallId]?.pending
        : undefined;
      return [
        {
          approvalId: part.approval.id,
          toolCallId: pending?.toolCallId ?? part.toolCallId,
          toolName: pending?.toolName ?? toolNameOf(part),
          input: pending ? pending.input : part.input
        }
      ];
    });
  }

  /**
   * @internal The approval id a tool call carries, from the newest message
   * back: a turn's approval sits near the end, so the read stops early.
   */
  async approvalId(
    session: ThinkSessionId,
    toolCallId: string
  ): Promise<string | undefined> {
    for await (const message of this.#handle(session).history({
      newestFirst: true
    })) {
      for (const part of message.parts) {
        const record = part as {
          toolCallId?: unknown;
          approval?: { id?: unknown };
        };
        if (
          record.toolCallId === toolCallId &&
          typeof record.approval?.id === "string"
        ) {
          return record.approval.id;
        }
      }
    }
    return undefined;
  }

  /**
   * @internal Whether the call `toolCallId` that waits in a session is a
   * client's to answer: false for a server tool's call (one that runs
   * here, or waits here for its approval), undefined when no such call
   * waits. Looked for in the reply streaming now, then from the newest
   * stored message back, a few messages: a waiting call sits at the end.
   */
  async isClientCall(
    session: ThinkSessionId,
    toolCallId: string
  ): Promise<boolean | undefined> {
    await this.lifecycle.ready();
    const live = this.#live.get(session);
    const waiting = (message: UIMessage | undefined) =>
      message?.parts.find(
        (part): part is ToolCallPart =>
          isToolCallPart(part) &&
          part.toolCallId === toolCallId &&
          (part.state === "input-available" ||
            part.state === "approval-requested" ||
            part.state === "approval-responded")
      );
    const built = live?.built ?? (await this.#build(session));
    // A call of the reply streaming now, before the reply holds it: by
    // the name it was made under, with this turn's tools.
    for (const chunk of live?.partial ?? []) {
      if (
        chunk.type === "tool-input-available" &&
        chunk.toolCallId === toolCallId
      ) {
        return (
          chunk.providerExecuted !== true &&
          built.overrides.get(chunk.toolName)?.executor !== "turn" &&
          (built.overrides.has(chunk.toolName) ||
            !isServerTool(built.tools, chunk.toolName))
        );
      }
    }
    let call = waiting(live?.reply);
    if (!call) {
      let seen = 0;
      for await (const message of this.#handle(session).history({
        newestFirst: true
      })) {
        call = waiting(asUIMessage(message));
        if (call || ++seen >= WAITING_CALL_WALK) break;
      }
    }
    return call && isClientCall(call, built.tools, built.overrides);
  }

  /**
   * @internal A session's settled operations are forgotten, as a clear of
   * its transcript forgets them: they answered messages that are gone.
   */
  forgetSettled(session: ThinkSessionId): void {
    for (;;) {
      const settled = this.#tasks.peekList({
        definition: OPERATION_DEFINITION,
        lane: laneOf(session),
        status: TERMINAL,
        results: false
      });
      for (const record of settled) this.#tasks.deleteRun(record.runId);
      if (settled.length === 0) break;
    }
  }

  /** @internal Abort everything in a session and clear its transcript. */
  async reset(session: ThinkSessionId, handoff?: string): Promise<void> {
    await this.abort(session);
    // A reset session's outputs are nobody's now.
    for (const runId of this.#outputValues.keys()) {
      if (this.#operationOf(runId)[0] === session)
        this.#outputValues.delete(runId);
    }
    const handle = this.#handle(session);
    this.#ownClears.set(session, (this.#ownClears.get(session) ?? 0) + 1);
    try {
      await handle.clearMessages();
    } finally {
      const left = (this.#ownClears.get(session) ?? 1) - 1;
      if (left === 0) this.#ownClears.delete(session);
      else this.#ownClears.set(session, left);
    }
    // The settled operations answered the transcript just cleared.
    this.forgetSettled(session);
    // The session's context read records of the messages just cleared.
    this.#contexts.delete(session);
    // The tool answers held for its cut-off turns answered them.
    dropHeldAnswers(
      this.lifecycle.storage.kv,
      (held) => held.session === session
    );
    this.#events.emit(session, { type: "reset" });
    if (handoff) {
      const note: UIMessage = {
        id: crypto.randomUUID(),
        role: "system",
        parts: [{ type: "text", text: handoff }]
      };
      const release = this.#markOwn(session, [note.id]);
      try {
        await handle.appendMessage(asSessionMessage(note));
      } finally {
        release();
      }
      this.#events.emit(session, { type: "message", message: note });
    }
  }

  /** @internal */
  subscribe(session: ThinkSessionId, listener: ThinkSessionListener) {
    return this.#events.subscribe(session, listener);
  }

  /** @internal The shared harness interface's watch. */
  async watch(session: ThinkSessionId): Promise<SessionWatch> {
    await this.lifecycle.ready();
    let watcher: Watcher | undefined;
    const early: SessionEvent[][] = [];
    // Listen before reading, so nothing that happens during the read is
    // lost; a message read and then re-sent only replaces itself.
    // Client tool calls carry the participant whose client runs them.
    const { tools } = await this.#build(session);
    let owner: string | undefined;
    const unsubscribe = this.#events.subscribe(session, (event) => {
      if (event.type === "chunk" && event.chunk.type === "start") {
        owner = ownerOf(event.chunk.messageMetadata);
      }
      // A run resolves the session's tools again; its calls follow those.
      const events = toSessionEvents(
        event,
        this.#live.get(session)?.tools ?? tools,
        owner
      );
      if (watcher) watcher.push(events);
      else early.push(events);
    });
    const open = this.#open(session);
    const running = open.find((record) => !isQueued(record));
    const live = this.#live.get(session);
    const partial = live
      ? live.partial.slice(live.discarded)
      : running
        ? this.#turnChunks(running.runId)
        : [];
    // The call in progress started with its owner.
    const started = partial.find((chunk) => chunk.type === "start");
    if (started?.type === "start") owner = ownerOf(started.messageMetadata);
    const messages = await this.messages(session);
    const state: SessionState = {
      messages: messages.map((message) => transcriptOf(message, tools)),
      pending: open.map((record) => ({
        operationId: this.#operationOf(record.runId)[1],
        status: isQueued(record) ? "queued" : "placed"
      })),
      ...(running && {
        run: {
          operations: [this.#operationOf(running.runId)[1]],
          ...(partial.length > 0 && {
            partial: partial.flatMap((chunk) => {
              const converted = toResponseChunk(chunk, {
                tools: live?.tools ?? tools,
                owner
              });
              return converted ? [converted] : [];
            })
          })
        }
      })
    };
    watcher = new Watcher(state, unsubscribe);
    for (const events of early) watcher.push(events);
    return watcher;
  }

  /**
   * @internal Whether the session's running operation has sent anything of
   * its reply yet: a tab that connects now can be replayed it.
   */
  async isStreaming(session: ThinkSessionId): Promise<boolean> {
    await this.lifecycle.ready();
    const running = this.#open(session).find((record) => !isQueued(record));
    if (!running) return false;
    const live = this.#live.get(session);
    if (live?.operationId === this.#operationOf(running.runId)[1]) {
      return live.partial.length > live.discarded;
    }
    // Left by an eviction: the turn's stream holds what was durable.
    return this.#turnChunks(running.runId).length > 0;
  }

  /** @internal The running operation and its model call's chunks so far. */
  async inFlight(session: ThinkSessionId): Promise<ThinkInFlight | undefined> {
    await this.lifecycle.ready();
    const running = this.#open(session).find((record) => !isQueued(record));
    if (!running) return undefined;
    const operationId = this.#operationOf(running.runId)[1];
    const live = this.#live.get(session);
    if (live?.operationId === operationId) {
      return {
        operationId,
        continuation: live.continues,
        chunks: live.partial.slice(live.discarded)
      };
    }
    // Left by an eviction: the turn's stream holds what was durable.
    const placed = this.#tasks.checkpointOf<Placed>(running.runId, PLACED_KEY);
    return {
      operationId,
      continuation:
        placed !== undefined && "continues" in placed && placed.continues,
      chunks: this.#turnChunks(running.runId)
    };
  }

  /**
   * Listen to every session's events, for a host that serves several
   * sessions over one set of connections. Returns the unsubscribe.
   */
  observe(listener: ThinkHarnessListener): () => void {
    return this.#events.observe(listener);
  }

  /** @internal */
  async createSession(parent?: ThinkSessionId): Promise<ThinkSession> {
    await this.lifecycle.ready();
    const id = crypto.randomUUID();
    await this.#ensureSession(id, parent);
    return this.session(id);
  }

  /** @internal Copy a session's active path into a new session. */
  async fork(from: ThinkSessionId): Promise<ThinkSession> {
    const source = this.#handle(from);
    const rows = await source.getHistoryRowStats();
    const fork = await this.createSession(from);
    const target = this.#handle(fork.id);
    let parentId: string | null = null;
    for (const row of rows) {
      const message = await source.getMessage(row.id);
      if (!message) continue;
      await target.appendMessage(message, { parentId });
      parentId = message.id;
    }
    // The copied turns keep the context they were sent with, so the fork's
    // next request opens with the same prompt as the session it came from.
    // And a tool parked for an approval keeps what it called, so the
    // fork's answer to it doesn't make those calls again.
    const ids = rows.map((row) => row.id);
    for (const [messageId, value] of await source.internal_annotations(
      CONTEXT_RECORD_KIND,
      ids
    )) {
      await target.internal_setAnnotation(
        CONTEXT_RECORD_KIND,
        messageId,
        value
      );
    }
    for (const [messageId] of await source.internal_annotations(
      PARKED_KIND,
      ids
    )) {
      // Read as a turn reads it: a record that does not read whole is
      // nothing kept, here too.
      // After the record's writes in line (a call that settles late adds
      // itself), so it is read whole.
      let parked: Record<string, ParkedCall> = {};
      await this.#parkedEdit(from, messageId, async () => {
        parked = await this.#parkedCalls(from, messageId);
      });
      if (Object.keys(parked).length === 0) continue;
      await this.#storeParked(fork.id, messageId, parked, target);
    }
    return fork;
  }

  /** @internal */
  async listSessions(): Promise<ThinkSessionInfo[]> {
    await this.lifecycle.ready();
    const busy = new Set(
      this.#open().map((record) => this.#operationOf(record.runId)[0])
    );
    return (await this.#sessions.internal_configs(SESSION_KEY))
      .map(({ sessionId, value }) => ({
        id: sessionId,
        // SAFETY: written only by sessionValue.
        ...(JSON.parse(value) as { parent?: string; createdAt: number })
      }))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map(({ id, parent }) => ({
        id,
        ...(parent !== undefined && { parent }),
        busy: busy.has(id)
      }));
  }

  // ── Running one operation ────────────────────────────────────────────────

  /**
   * One attempt of an operation's run. The first places it (what it brings
   * goes into the transcript when its turn starts, not when it is
   * accepted); every attempt then runs the chat module's turn definition,
   * whose `respond` is the harness's model-and-tools loop. A later attempt,
   * after a reset, finds the placement in the run's checkpoint and what the
   * reply streamed so far in the turn's stream.
   */
  async #operate(
    stored: OperationRunInput,
    run: TaskStep
  ): Promise<OperationOutcome | TaskSettlement> {
    const [session, operationId] = this.#operationOf(run.id);
    let finish = () => {};
    const live: LiveRun = {
      operationId,
      ...(stored.dispatched && { dispatched: true }),
      ...(stored.toolAnswer && { toolAnswer: true }),
      partial: [],
      discarded: 0,
      continues: false,
      done: new Promise<void>((resolve) => {
        finish = resolve;
      })
    };
    this.#live.set(session, live);
    // Whether the chat turn started: from then on it frames its own end.
    let turned = false;
    try {
      let placed = run.checkpoint.get<Placed>(PLACED_KEY);
      if (!placed) {
        // Carried forward from a released version, part way through.
        const legacy = run.checkpoint.get<TurnState>(TURN_KEY);
        placed = legacy
          ? await this.#carryTurn(run, session, legacy, live)
          : stored.input.kind === "messages" && stored.input.messages.length > 0
            ? // The request's messages are stored here, as the turn starts.
              await this.#groupedNow(
                "persist_incoming_messages",
                "turn",
                {
                  session,
                  operationId,
                  continuation: false,
                  // As `chat_turn` is told below: a submission's store is
                  // the submission's.
                  ...(stored.toolAnswer === true
                    ? { origin: "tool-answer" as const }
                    : this.#submissionAttempts.has(
                          submissionAttemptKey(session, operationId)
                        )
                      ? { origin: "submission" as const }
                      : {})
                },
                {},
                () => this.#place(run, session, operationId, stored, live)
              )
            : await this.#place(run, session, operationId, stored, live);
      }
      if ("ended" in placed) {
        this.#endUnrunChatTurn(run.id, placed.ended);
        return placed.ended;
      }
      // Results an earlier attempt's tools returned that were too large
      // for the reply's stream are read from their steps, for the calls
      // the rebuilt reply shows unanswered.
      const split = run.checkpoint.get<Record<string, true>>(PIECES_KEY);
      for (const name of Object.keys(split ?? {})) {
        const recorded = (await journalled(run, name, async () => ({
          outcome: { ok: false, errorText: INTERRUPTED_TOOL_ERROR }
        }))) as { outcome?: ToolOutcome } | undefined;
        (live.journalled ??= new Map()).set(
          name.slice(name.indexOf(":", 5) + 1),
          recorded?.outcome ?? { ok: false, errorText: INTERRUPTED_TOOL_ERROR }
        );
      }
      let built =
        live.built ??
        (await this.#prepared(
          session,
          operationId,
          placed.continues,
          () => this.#build(session),
          // A tab's answer through the chat dispatch places a continuing
          // turn: its setup is named as the turn a tool's answer starts.
          stored.toolAnswer === true || placed.trigger === "tool-answer"
        ));
      // Tools a caller lent this turn, with the function that runs them:
      // client tools, so they go last, as in Think: one with the name of a
      // server tool, or of a tool a tab declared, is the tool for this
      // turn, and this turn's caller runs it.
      const lent = this.#lentTools.get(run.id);
      if (lent) {
        const overrides = new Map(built.overrides);
        for (const name of Object.keys(lent)) {
          if (Object.hasOwn(built.tools, name)) {
            overrides.set(name, {
              // A lent tool with no executor is the caller's to answer
              // after the turn, as any client tool's call is.
              executor:
                typeof lent[name]?.execute === "function" ? "lent" : "client",
              // The tool the name had before any override this turn.
              replaced: built.overrides.get(name)?.replaced ?? built.tools[name]
            });
          }
        }
        built = { ...built, tools: { ...built.tools, ...lent }, overrides };
      }
      live.tools = built.tools;
      live.continues = placed.continues;
      // What earlier attempts streamed, which this one continues.
      if (run.attempt > 1) {
        live.partial = this.#streamChunks(chatTurnStreamId(run.id));
        live.discarded =
          this.#tasks.checkpointOf<number>(run.id, CHAT_DISCARDED_CHECKPOINT) ??
          0;
      }
      this.#events.emit(session, {
        type: "run-start",
        operationId,
        continuation: placed.continues || live.partial.length > live.discarded
      });
      try {
        const host = this.#chatHosts.get(session);
        const turn = chatTurnDefinition(
          {
            tasks: this.#tasks,
            streams: this.#streams,
            sessions: this.#sessions,
            kv: this.lifecycle.storage.kv,
            session,
            // With a host on the shared dispatch, the turn frames its own
            // reply to the tabs, as AIChatAgent's does (H2c), and keeps its
            // end for a tab that is away.
            // Read per frame: with no tab connected, and no host watching
            // the frames itself (a parent following an agent-tool run),
            // the turn is given no sender, so no frame is serialized.
            get webSockets() {
              const sockets = host?.webSockets;
              if (!sockets?.broadcast || sockets.observed?.()) return sockets;
              for (const _ of sockets.getConnections()) return sockets;
              return { getConnections: () => sockets.getConnections() };
            },
            ...(host?.emit && { emit: host.emit }),
            // The list a turn sends with its end is the host's view of the
            // chat too, when it keeps one (its window).
            ...(host?.transcript && { transcript: host.transcript }),
            // What the host holds in memory: a turn whose transcript ends
            // at the newest of those messages gives the model them, and
            // does not read the stored path again.
            ...(host?.heldMessages && { heldMessages: host.heldMessages }),
            ...(host?.heldIsWhole && { heldIsWhole: host.heldIsWhole }),
            // The chat module's grouping spans around the turn's steps
            // (`chat_turn`, the store of the reply), with what this
            // harness says of the turn: its trigger, channel and
            // continuation, as its own spans carry them.
            span: (name, phase, attributes, work) =>
              this.#groupedNow(
                name,
                phase,
                {
                  session,
                  operationId,
                  continuation: placed.continues,
                  ...(stored.toolAnswer === true ||
                  placed.trigger === "tool-answer"
                    ? { origin: "tool-answer" as const }
                    : this.#submissionAttempts.has(
                          submissionAttemptKey(session, operationId)
                        )
                      ? { origin: "submission" as const }
                      : {})
                },
                attributes,
                work
              )
          },
          this.#chatHost(run, session, operationId, built, placed, live),
          // The transcript a turn sends names the waiting requests' messages.
          { name: OPERATION_DEFINITION }
        );
        const body = stored.body ?? (await this.#requestBody(session, run.id));
        const input: ChatTurnInput = {
          session,
          trigger: placed.trigger,
          // "Continue the last reply": the definition runs it whatever the
          // reply ends in. A tool answer's continuation it drops when the
          // reply already went on to the model's answer.
          ...(placed.continues &&
            placed.trigger === "server" && { mode: "continue" as const }),
          ...(placed.questionId !== undefined && {
            questionId: placed.questionId
          }),
          // As declared, schemas and all: the turn keeps them as the
          // chat's request context, which later turns read.
          clientTools: [...built.clientTools],
          // A turn that brings no body runs with the chat's last request's,
          // as on Think.
          ...(body && { body })
        };
        // A body given to "continue the last turn" is that turn's only, as
        // on Think: the chat's request context, which the turn definition
        // rewrites for a turn placed as a new reply, is put back after it,
        // so the next turn that brings no body runs with the chat's own.
        const pinned =
          stored.input.kind === "reply" && stored.body !== undefined;
        // Read once per run and kept on it: an attempt after a reset finds
        // the override already stored, and still puts back the chat's own.
        let context: string | null | undefined;
        if (pinned) {
          const kept = run.checkpoint.get<{ context: string | null }>(
            PINNED_CONTEXT_KEY
          );
          context = kept
            ? kept.context
            : await this.#handle(session).internal_config(
                CHAT_REQUEST_CONTEXT_KEY
              );
          if (!kept) run.checkpoint.set(PINNED_CONTEXT_KEY, { context });
        }
        let result: Awaited<ReturnType<typeof turn>>;
        try {
          turned = true;
          result = await turn(input, run);
        } finally {
          if (pinned) {
            await this.#handle(session).internal_setConfig(
              CHAT_REQUEST_CONTEXT_KEY,
              context ?? null
            );
          }
        }
        if (result instanceof TaskSettlement) return result;
        const ended = await this.#outcome(run, session, result, live);
        // The turn has ended: the failure kept for a give-up goes.
        this.#forgetFailure(run);
        // Whether the turn continued a reply goes with its result, so a
        // report made again after a reset still says so.
        const outcome: OperationOutcome = live.continued
          ? { ...ended, continuation: true }
          : ended;
        // A turn that ends unanswered without a throw (its reply could not
        // be stored, say) is a failed attempt for its span too. A stop is
        // read from the run's signal below.
        if (
          "status" in outcome &&
          outcome.status === "unanswered" &&
          outcome.reason !== "aborted"
        ) {
          live.failure ??= new Error(outcome.reason ?? "unanswered");
        }
        return outcome;
      } finally {
        this.#events.emit(session, { type: "run-end", operationId });
      }
    } catch (error) {
      live.failure ??= error;
      if (endsAttempt(error, run)) throw error;
      console.error(`ThinkHarness operation ${operationId} failed`, error);
      const ended = await this.#giveUp(run, session, errorText(error), live);
      this.#forgetFailure(run);
      // A failure before the turn started (building the session's tools
      // and prompt, say) framed nothing: the tab that asked is told.
      if (!turned) this.#endUnrunChatTurn(run.id, ended);
      return ended;
    } finally {
      // A cancelled attempt keeps the reply it streamed; its run has no
      // result to name it, so the inspection reads it from here.
      const keptId =
        live.reply?.id ??
        replyIdOf(
          live.partial.slice(
            Math.max(live.discarded, this.#discardedOf(run.id))
          )
        );
      // Only a reply that was stored: a `start` names one before it has
      // any parts, and a stop then stores nothing.
      const stored =
        run.signal.aborted && keptId !== undefined
          ? await this.#handle(session)
              .getMessage(keptId)
              .catch(() => null)
          : null;
      if (stored) {
        // Best-effort: a failed write must not keep the attempt from
        // finishing, or the operations queued behind it would wait.
        try {
          this.#tasks.patchMetadata(run.id, KEPT_REPLY_KEY, {
            messageId: stored.id
          });
        } catch (error) {
          console.warn("ThinkHarness could not record a kept reply", error);
        }
      }
      // The attempt's operation span ends with it. A stopped attempt is
      // cancelled, and one whose last model call (or the attempt itself)
      // failed is failed, as a wrapped `streamText` call ends its span.
      // What its model calls used is on the span however it ends.
      const totals = tracedTotals(live);
      if (run.signal.aborted) {
        live.trace?.fail(
          new DOMException("The operation was aborted.", "AbortError"),
          totals
        );
      } else if (live.failure !== undefined) {
        live.trace?.fail(live.failure, totals);
      }
      // Otherwise its totals, or nothing when no model call finished.
      // Ending a span twice is a no-op.
      live.trace?.finish(totals);
      if (this.#live.get(session) === live) this.#live.delete(session);
      finish();
    }
  }

  /** How the turn definition's result ends the operation. */
  async #outcome(
    run: TaskStep,
    session: ThinkSessionId,
    result: ChatTurnResult,
    live: LiveRun
  ): Promise<OperationOutcome> {
    if (result.status === "completed" || result.status === "skipped") {
      // The reply this attempt stored is at hand; one stored by an earlier
      // attempt (a recovery that reused it) is read.
      const reply =
        result.messageId === undefined
          ? undefined
          : live.stored?.id === result.messageId &&
              // Inline media is stored apart from its message: read back.
              !live.stored.parts.some((part) => part.type === "file")
            ? asStored(live.stored)
            : await this.#storedReply(session, result.messageId);
      if (reply) {
        // A run whose report never comes (its row was removed first) would
        // leave its reply here: the oldest goes, and its report reads the
        // stored message.
        if (this.#repliesAtEnd.size >= MAX_REPLIES_AT_END) {
          const oldest = this.#repliesAtEnd.keys().next().value;
          if (oldest !== undefined) this.#repliesAtEnd.delete(oldest);
        }
        this.#repliesAtEnd.set(run.id, reply);
      }
      const outcome = outcomeOf({}, reply);
      // A recovery that reused the saved reply has the output its
      // placement kept.
      const placed = run.checkpoint.get<Placed>(PLACED_KEY);
      const output =
        live.output ??
        (placed && !("ended" in placed) ? placed.output : undefined);
      // The output as its schema produced it, for the caller waiting on
      // it: the most recent few, oldest dropped first.
      if (live.outputValue !== undefined) {
        const runId = this.#runIdFor(session, live.operationId);
        this.#outputValues.set(runId, live.outputValue);
        if (this.#outputValues.size > MAX_OUTPUT_VALUES) {
          const oldest = this.#outputValues.keys().next().value;
          if (oldest !== undefined) this.#outputValues.delete(oldest);
        }
      }
      return outcome.status === "done" && output !== undefined
        ? { ...outcome, output }
        : outcome;
    }
    // The definition gave up on an interrupted turn, past the budget or as
    // `onRecovery` chose. It stored the partial itself, with its cut-off
    // tool calls repaired: that reply is kept as it is, and only the turn's
    // stream, which nothing will resume, is dropped.
    if (
      live.declined ||
      result.error === TURN_NOT_CONTINUED ||
      chatRecoveryGaveUp(run)
    ) {
      const streams = this.#streams.__DO_NOT_USE_WILL_BREAK__sync();
      const streamId = chatTurnStreamId(run.id);
      // The stored partial is named by its stream (the loop may never have
      // run in this attempt). A call left for a rerun nobody will make is
      // failed as interrupted, as any given-up reply's open calls are.
      // Every attempt starts its reply in the same stream, and an empty
      // one stores nothing: the newest start whose reply is stored names it.
      const handle = this.#handle(session);
      const candidates = [
        result.messageId,
        ...this.#streamChunks(streamId)
          .flatMap((chunk) =>
            chunk.type === "start" && chunk.messageId !== undefined
              ? [chunk.messageId]
              : []
          )
          .reverse(),
        live.reply?.id
      ];
      let stored: Awaited<ReturnType<typeof handle.getMessage>> = null;
      for (const id of new Set(candidates)) {
        if (id === undefined) continue;
        stored = await handle.getMessage(id);
        if (stored) break;
      }
      if (stored) {
        const message = asUIMessage(stored);
        const settled = settleOpenCalls(message, "interrupted", live.unrun);
        if (settled !== message) {
          await this.#commit(run, session, undefined, (put) =>
            put(settled, {})
          );
          this.#events.emit(session, { type: "message", message: settled });
        }
      }
      if (streams.getStream(streamId)) streams.deleteUnchecked(streamId);
      // What the turn's last model call failed with: the failure itself
      // while this isolate has it, its text after a restart. With neither
      // (the last call stalled, or none was made), the sentence the
      // definition ended the turn with, which is the one a tab is shown.
      const failedWith = this.#failedWith.get(run.id);
      const gaveUpWith =
        (failedWith !== undefined
          ? boundedFailure(failedWith)
          : (run.checkpoint.get<string | null>(FAILED_WITH_KEY) ??
            undefined)) ?? result.error;
      return {
        status: "unanswered",
        // A turn the app declined to continue says so; one recovery gave
        // up on, or the host abandoned, was interrupted.
        reason:
          (live.declined || result.error === TURN_NOT_CONTINUED) &&
          !live.abandoned
            ? TURN_NOT_CONTINUED
            : live.declinedLive && result.error !== undefined
              ? // The failure the run saw, as the tab's request reports it.
                failureReason(result.error)
              : "interrupted",
        // What recovery gave the turn up over, beside the reason.
        ...(!live.abandoned &&
          !live.declined &&
          !live.declinedLive &&
          result.error !== TURN_NOT_CONTINUED &&
          gaveUpWith !== undefined && { gaveUpWith }),
        ...(stored && { messageId: stored.id })
      };
    }
    return this.#giveUp(run, session, result.error ?? result.status, live);
  }

  /** Drop what a run kept of its last failed model call. */
  #forgetFailure(run: TaskStep): void {
    this.#failedWith.delete(run.id);
    if (run.checkpoint.get(FAILED_WITH_KEY) != null) {
      run.checkpoint.set(FAILED_WITH_KEY, null);
    }
  }

  /**
   * End the operation from inside its run: keep what it streamed, fail the
   * tool calls it left open, and settle it `unanswered` with `reason`.
   */
  async #giveUp(
    run: TaskStep,
    session: ThinkSessionId,
    reason: string,
    live: LiveRun
  ): Promise<OperationOutcome> {
    const kept = await this.#keepStreamed(run, session, run.id, reason, live);
    return {
      status: "unanswered",
      reason,
      ...(kept && { messageId: kept.id })
    };
  }

  /**
   * The chat module's host for one attempt: the harness's loop as
   * `respond`, and the harness's hooks and recovery policy.
   */
  #chatHost(
    run: TaskStep,
    session: ThinkSessionId,
    operationId: string,
    built: SessionBuild,
    placed: PlacedTurn,
    live: LiveRun
  ): ChatHost {
    const { tools } = built;
    const recovery = this.#options.recovery;
    const hooks = this.#options.hooks;
    // Whether an earlier attempt of this run ran in this isolate: its
    // recovery then follows a failure the run saw itself (a stalled call),
    // not a reset.
    const liveRetry = this.#attemptedHere.has(run.id);
    // The oldest goes, one at a time: a turn that waits to be tried again
    // is among the newest, and is not forgotten for another session's run.
    if (!liveRetry && this.#attemptedHere.size >= 1024) {
      const oldest = this.#attemptedHere.values().next().value;
      if (oldest !== undefined) this.#attemptedHere.delete(oldest);
    }
    this.#attemptedHere.add(run.id);
    return {
      respond: async (call) => {
        // What the definition dropped before asking again (`persist:
        // false`) is not part of the reply.
        live.discarded = this.#discardedOf(run.id);
        return this.#respond(call, {
          run,
          session,
          operationId,
          built,
          placed,
          live
        });
      },
      options: {
        // As Think: the tab that asked gets the stored transcript before
        // its turn's end, with the others.
        transcriptToOrigin: true,
        notContinuedMessage: TURN_NOT_CONTINUED,
        // The host's window of the chat, when it has one: the turn reads
        // and sends its tabs that, not the whole chat.
        ...(this.#options.hydrationByteBudget && {
          hydrationByteBudget: this.#options.hydrationByteBudget()
        }),
        recovery: {
          ...recovery?.chatRecovery,
          // Recoveries without progress, as the turn definition counts
          // them.
          maxAttempts: recovery?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          // The loop watches each model call itself: a tool may take longer
          // than the model may stay silent.
          stallTimeoutMs: 0
        }
      },
      hooks: {
        sanitizeForPersistence: (message: UIMessage) => {
          const stored = hooks?.storedReply?.(message) ?? message;
          live.stored = stored;
          return stored;
        },
        transformChunk: (chunk) => {
          live.partial.push(chunk);
          this.#events.emit(session, { type: "chunk", operationId, chunk });
          if (hooks?.onChunk) {
            try {
              hooks.onChunk({ session, operationId, chunk });
            } catch (error) {
              console.error("ThinkHarness onChunk hook failed", error);
            }
          }
          return chunk;
        },
        classifyError: (error) =>
          error instanceof ModelCallError
            ? error.kind === "retry"
              ? "transient"
              : error.kind === "context-overflow"
                ? "overflow"
                : "terminal"
            : "terminal",
        onContextOverflow: async (call) => {
          if (hooks?.onContextOverflow) {
            const room = await hooks.onContextOverflow({
              session,
              operationId,
              signal: call.signal
            });
            // A turn stopped while its host made room ends as stopped, not
            // as the overflow: the definition goes round once more and
            // finds its signal aborted before it asks the model.
            return room || call.signal.aborted;
          }
          try {
            await this.#handle(session).compact();
          } catch (error) {
            console.warn("ThinkHarness could not compact the session", error);
          }
          return true;
        },
        onRecovery: async (context) => {
          const replyId = replyIdOf(live.partial.slice(live.discarded));
          const partial =
            context.partialParts.length > 0 && replyId !== undefined
              ? ({
                  id: replyId,
                  role: "assistant",
                  parts: context.partialParts
                } as UIMessage)
              : undefined;
          // A stop while the host decides is not held up by the decision:
          // a hook does not watch the turn's signal, and the stopped turn
          // asks the model nothing whatever it would have answered.
          let stopped!: () => void;
          const stop = new Promise<undefined>((resolve) => {
            stopped = () => resolve(undefined);
          });
          if (run.signal.aborted) stopped();
          else run.signal.addEventListener("abort", stopped, { once: true });
          const asked = this.#extensions.hook("onRecovery", {
            session,
            operationId,
            attempt: context.attempt,
            partial,
            recoveryData: context.recoveryData,
            // What the interrupted turn was asked with.
            body: await this.#requestBody(session, run.id),
            clientTools: built.clientTools
          });
          // What a hook let go of throws later is its own.
          void asked.catch(() => undefined);
          const decision = await Promise.race([asked, stop]).finally(() =>
            run.signal.removeEventListener("abort", stopped)
          );
          if (run.signal.aborted) return undefined;
          // What was streamed is dropped: the reply is not rebuilt from it.
          // An options object is the definition's own answer, as given.
          if (decision === "abandon") {
            live.abandoned = true;
            return { continue: false };
          }
          // A decline after a reset reads as declined. After a failure
          // this run saw itself, the operation ends with that failure, as
          // on Think: the caller is handed the stream's own error.
          if (
            typeof decision === "object" &&
            decision.continue === false &&
            !liveRetry
          ) {
            live.declined = true;
          }
          if (
            typeof decision === "object" &&
            decision.continue === false &&
            liveRetry
          ) {
            live.declinedLive = true;
          }
          // A cut model call's run goes on with a new attempt: whoever
          // follows the operation is told the one it was reading was cut.
          // A context overflow that made room is tried again within the
          // turn: no interruption, the caller hears it through to its end.
          if (
            this.#cut.delete(operationId) &&
            !(typeof decision === "object" && decision.continue === false)
          ) {
            this.#events.emit(session, { type: "interrupted", operationId });
          }
          return typeof decision === "object" ? decision : undefined;
        },
        // A server tool call an interruption cut off is reported to the
        // model as interrupted, unless its tool is safe to run again.
        repairInterruptedToolPart: (part) => {
          // Not cut off: its turn failed before it was started.
          if (live.unrun?.has((part as ToolCallPart).toolCallId)) {
            return part as InterruptedToolPart;
          }
          // A stop, not an interruption: an approved call this attempt
          // never started stays approved, so a tab's later result for it
          // still lands and continues, as on Think.
          if (
            run.signal.aborted &&
            (part as { state?: unknown }).state === "approval-responded" &&
            !live.started?.has((part as ToolCallPart).toolCallId)
          ) {
            return part as InterruptedToolPart;
          }
          // Finished, with a result too large for the reply's stream: its
          // step had it.
          const journalledOutcome = live.journalled?.get(
            (part as ToolCallPart).toolCallId
          );
          if (journalledOutcome) {
            return withOutcome(
              part as ToolCallPart,
              journalledOutcome
            ) as InterruptedToolPart;
          }
          const name = toolNameOf(part as ToolCallPart);
          const tool = toolOf(tools, built.overrides, part as ToolCallPart);
          // A call whose input was still streaming was never made: the
          // model is told so, whatever the tool's recovery.
          const streaming =
            (part as { state?: unknown }).state === "input-streaming";
          const repaired =
            tool && !streaming && toolRecovery(tool) === "rerun"
              ? part
              : ({
                  ...part,
                  state: "output-error",
                  // A lent tool went with its caller's turn; a
                  // `beforeTurn` tool comes back only when the hook runs
                  // again, after this repair: both calls were cut short.
                  errorText: !tool
                    ? executorOf(part as ToolCallPart) === "lent" ||
                      executorOf(part as ToolCallPart) === "turn"
                      ? INTERRUPTED_TOOL_ERROR
                      : `Tool "${name}" is no longer available.`
                    : streaming
                      ? INPUT_CUT_OFF_ERROR
                      : INTERRUPTED_TOOL_ERROR
                } as InterruptedToolPart);
          const own = this.#options.repairInterruptedToolPart;
          return own
            ? (own(
                part,
                repaired,
                new Set(built.clientTools.map((tool) => tool.name))
              ) as InterruptedToolPart)
            : repaired;
        }
      }
    };
  }

  /**
   * Place an operation: write what it brings to the transcript, with the
   * placement in the run's checkpoint, in one transaction. Returns how the
   * turn runs, or how the operation ended when placing ended it.
   */
  async #place(
    run: TaskStep,
    session: ThinkSessionId,
    operationId: string,
    stored: OperationRunInput,
    live: LiveRun
  ): Promise<Placed> {
    const handle = this.#handle(session);
    const { input, source } = stored;
    const placed: UIMessage[] = [];
    let turn: Placed | undefined;
    let unanswered: string | undefined;
    const progress = (next: Placed) => {
      turn = next;
      run.checkpoint.set(PLACED_KEY, next);
    };

    switch (input.kind) {
      case "messages": {
        let messages = input.messages;
        if (source === "client") {
          // Untrusted input may only add user messages. It may not rewrite
          // a stored message, even one off the active path, by reusing its
          // id: those are dropped.
          // A tab's reconciled list may also bring replies the transcript
          // lacks: before the question it ends in, or after it (Think
          // stores a reply the tab sends after its question and answers
          // from there; turning the list away lost the question).
          const allowed = (message: UIMessage) =>
            message.role === "user" ||
            (stored.reconciled === true && message.role === "assistant");
          if (!messages.every(allowed)) {
            unanswered = "client_role";
            break;
          }
        }
        // One rule for every way in: a message whose id the transcript
        // already holds, on the active path or off it, is left exactly as
        // it is stored. Written again, it would take the turn's place in
        // the conversation and every later message would leave the path.
        const held = messages.length > 0;
        const fresh: UIMessage[] = [];
        // Two messages of one call under one id: the first is kept, as a
        // stored one would be.
        const taken = new Set<string>();
        for (const message of messages) {
          if (taken.has(message.id)) continue;
          taken.add(message.id);
          if (!(await handle.getMessage(message.id))) fresh.push(message);
        }
        messages = fresh;
        // What a tab's reconciled list holds in another form than the
        // transcript's goes over the stored rows, in place.
        if (stored.rewrites && stored.rewrites.length > 0) {
          const rewrites = stored.rewrites;
          await this.#commit(run, session, undefined, (put) => {
            // As the server's write: the message keeps the stored row's
            // metadata, reserved keys included, which a client's write
            // would strip.
            for (const message of rewrites) put(message, { source: "server" });
          });
        }
        const last = messages.at(-1);
        if (!last) {
          if (stored.asksAgain === undefined) {
            // The host's own messages were all stored already: the turn
            // answers at the end of the conversation as it stands.
            const latest =
              held && source === "server" ? await handle.getLatestLeaf() : null;
            if (latest) {
              this.lifecycle.storage.transactionSync(() =>
                progress({
                  trigger: "submit-message",
                  questionId: latest.id,
                  continues: false
                })
              );
              break;
            }
            unanswered = "empty";
            break;
          }
          progress({
            trigger: "submit-message",
            questionId: stored.asksAgain,
            continues: false
          });
          break;
        }
        // What the host stamps on the operation's user messages goes in
        // with them: one write, before the turn reads its window.
        const stamp = this.#options.questionMetadata?.(operationId);
        const reserved = new Set(this.#options.reservedMetadataKeys ?? []);
        const stamped = (message: UIMessage): UIMessage => {
          if (stamp === undefined || message.role !== "user") return message;
          // A client cannot set a reserved key: only the stamp's is kept.
          const own = Object.fromEntries(
            Object.entries(
              (message.metadata as Record<string, unknown> | undefined) ?? {}
            ).filter(([key]) => !reserved.has(key))
          );
          return { ...message, metadata: { ...own, ...stamp } };
        };
        await this.#commit(run, session, undefined, (put) => {
          let parentId: string | undefined;
          for (const sent of messages) {
            const message = stamped(sent);
            put(message, {
              parentId,
              source: message === sent ? source : "server"
            });
            parentId = message.id;
            placed.push(message);
          }
          progress({
            trigger: "submit-message",
            questionId: last.id,
            continues: false,
            ...(input.owner !== undefined && { owner: input.owner })
          });
        });
        break;
      }
      case "answer": {
        const history = asUIMessages(await handle.getHistory());
        // A continuation's setup: its attempt finds it built (`live.built`).
        const built = await this.#prepared(
          session,
          operationId,
          true,
          () => this.#build(session),
          true
        );
        const { tools } = built;
        // The answered message is published before the model loop runs, if
        // it runs at all: watches read its client tools from these. The
        // loop uses this build too.
        live.tools = tools;
        live.built = built;
        const answer = input.answer;
        if (answer.type === "tool-result" && source === "client") {
          // A client answers only its own tools. A server tool's result
          // comes from running it, under its approval policy.
          // The call this answer would settle, as answerToolCall finds it:
          // a provider may reuse a tool-call id across replies, and an
          // earlier, settled call of that id says nothing of this one.
          const call = answeredMessage(
            history,
            toolCallAnswer(answer)
          )?.parts.find(
            (part): part is ToolCallPart =>
              isToolCallPart(part) &&
              part.toolCallId === answer.toolCallId &&
              (part.state === "input-available" ||
                part.state === "approval-responded")
          );
          // Whose the call is was fixed when it was made and is recorded
          // with it: a declaration that comes with the answer, or after
          // the call, does not make a server call the client's.
          if (call && !isClientCall(call, tools, built.overrides)) {
            unanswered = "not_client_tool";
            break;
          }
        }
        if (answer.type === "tool-result" && input.from !== undefined) {
          // Only the client of the participant who started the turn runs
          // a client tool.
          // The call this answer settles, as answerToolCall finds it: a
          // provider may reuse a tool-call id across replies.
          const owner = ownerOf(
            answeredMessage(history, toolCallAnswer(answer))?.metadata
          );
          if (owner !== undefined && owner !== input.from) {
            unanswered = "not_owner";
            break;
          }
        }
        const answered = answerToolCall(history, toolCallAnswer(answer));
        if (!answered) {
          unanswered = "not_waiting";
          break;
        }
        // A refused approval inside a tool's call (`<callId>/<n>`): what
        // the parked tool kept goes, since it will not run again.
        if (
          answer.type === "approval" &&
          !answer.approved &&
          answer.approvalId.includes("/")
        ) {
          const refused = answered.parts.find(
            (part) =>
              isToolCallPart(part) && part.approval?.id === answer.approvalId
          );
          if (refused && isToolCallPart(refused)) {
            await this.#unpark(session, answered.id, refused.toolCallId);
          }
        }
        const latest = history.at(-1);
        const continues =
          input.autoContinue &&
          latest?.id === answered.id &&
          nextAction(
            { streamId: undefined, pendingModel: true, steps: 0 },
            answered,
            (name, part) => answersHere(tools, name, part, built.overrides),
            Number.POSITIVE_INFINITY
          )._tag !== "await-input";
        const owner = ownerOf(answered.metadata);
        await this.#commit(run, session, undefined, (put) => {
          put(answered);
          placed.push(answered);
          // An answer that does not continue the turn ends the operation
          // with the answered message.
          progress(
            continues
              ? {
                  trigger: "tool-answer",
                  continues: true,
                  ...(owner !== undefined && { owner })
                }
              : { ended: outcomeOf({}, answered) }
          );
        });
        break;
      }
      case "regenerate": {
        // The chat as its host holds it in memory, when that ends where
        // the transcript does: the stored path is not read to find the
        // question.
        const held = this.#chatHosts.get(session)?.heldMessages?.();
        const history =
          held !== undefined &&
          held.length > 0 &&
          held.at(-1)?.id === (await handle.getLatestLeaf())?.id
            ? held
            : asUIMessages(await handle.getHistory());
        const target =
          input.messageId ??
          [...history].reverse().find((message) => message.role === "user")?.id;
        if (!target || !(await handle.getMessage(target))) {
          unanswered = "not_found";
          break;
        }
        this.lifecycle.storage.transactionSync(() =>
          progress({
            trigger: "regenerate-message",
            questionId: target,
            continues: false
          })
        );
        break;
      }
      case "reply": {
        // A new reply after the latest message, whoever wrote it: Think's
        // continueLastTurn() writes a new assistant message, not an append.
        let latest = await handle.getLatestLeaf();
        // As on Think: a stored reply that holds nothing (an older release
        // stored one when a cut fell in the reasoning) is removed, and its
        // question is answered in a new reply.
        if (input.continuation && latest && replyIsRemovedAsEmpty(latest)) {
          await handle.deleteMessages([latest.id]);
          latest = await handle.getLatestLeaf();
        }
        if (!latest) {
          unanswered = "not_found";
          break;
        }
        // While the latest reply still waits on a client (a client tool's
        // call, an approval), a continuation has nothing to answer yet: the
        // client's answer continues that reply. A new reply asks anyway.
        // As on Think, from the client tools the session's client declared:
        // no build for it.
        if (input.continuation) {
          // The declaration the turn's tools are built from (`#build`).
          const declared =
            this.#unstoredTools.get(session) ??
            (await handle.internal_config(CLIENT_TOOLS_KEY));
          const parsed: unknown = declared === null ? [] : JSON.parse(declared);
          const clientTools = new Set(
            (Array.isArray(parsed) ? parsed : []).flatMap((tool: unknown) =>
              tool !== null &&
              typeof tool === "object" &&
              typeof (tool as { name?: unknown }).name === "string"
                ? [(tool as { name: string }).name]
                : []
            )
          );
          if (continuationWaitsOnClient([latest], clientTools)) {
            unanswered = "awaiting_client";
            break;
          }
        }
        this.lifecycle.storage.transactionSync(() =>
          progress({
            trigger: "submit-message",
            questionId: latest.id,
            continues: false
          })
        );
        break;
      }
      case "continue": {
        const latest = await handle.getLatestLeaf();
        if (!latest) {
          unanswered = "not_found";
          break;
        }
        // A turn carried behind other work, whose conversation that work
        // moved on before it was taken up, is not run: it would extend a
        // reply that is not its own.
        if (stored.carriedAt !== undefined && latest.id !== stored.carriedAt) {
          unanswered = "interrupted";
          break;
        }
        const owner = ownerOf(latest.metadata);
        this.lifecycle.storage.transactionSync(() =>
          progress(
            latest.role === "assistant"
              ? {
                  // Continuing a reply extends it, as a tool answer's turn
                  // does.
                  trigger: stored.toolAnswer ? "tool-answer" : "server",
                  continues: true,
                  ...(owner !== undefined && { owner })
                }
              : {
                  trigger: "submit-message",
                  questionId: latest.id,
                  continues: false
                }
          )
        );
        break;
      }
    }

    live.placed = new Set(placed.map((message) => message.id));
    for (const message of placed) {
      this.#events.emit(session, { type: "message", message, operationId });
    }
    if (unanswered !== undefined || !turn) {
      return {
        ended: { status: "unanswered", reason: unanswered ?? "not_found" }
      };
    }
    const result: Placed = turn;
    if ("ended" in result) return result;
    this.#events.emit(session, {
      type: "operation",
      status: { operationId, status: "placed" }
    });
    return result;
  }

  /**
   * Place a turn a released version left part way, from its progress: keep
   * what its interrupted model call streamed, report the tool calls it had
   * started as interrupted, and continue its reply, in one transaction with
   * the placement.
   */
  async #carryTurn(
    run: TaskStep,
    session: ThinkSessionId,
    state: TurnState,
    live: LiveRun
  ): Promise<Placed> {
    const handle = this.#handle(session);
    const stored =
      state.messageId === null
        ? null
        : await handle.getMessage(state.messageId);
    const existing = stored ? asUIMessage(stored) : undefined;
    if (state.ended) return { ended: outcomeOf(state.ended, existing) };
    const chunks = this.#streamChunks(state.streamId);
    let reply = existing;
    if (chunks.length > 0) {
      const rebuilt = accumulate(
        state.messageId ?? crypto.randomUUID(),
        existing,
        chunks
      );
      if (rebuilt) reply = settledPartial(rebuilt);
    }
    if (state.abandon !== undefined) {
      const reason = state.abandon;
      const kept = reply && settleOpenCalls(reply, reason);
      const keep = kept && hasContent(kept) ? kept : undefined;
      let ended: Placed = {
        ended: {
          status: "unanswered",
          reason,
          ...(keep && { messageId: keep.id })
        }
      };
      await this.#commit(run, session, state.streamId ?? undefined, (put) => {
        if (keep) put(keep, { parentId: state.parentId ?? undefined });
        run.checkpoint.set(PLACED_KEY, ended);
      });
      if (keep) {
        this.#events.emit(session, { type: "message", message: keep });
      } else {
        ended = { ended: { status: "unanswered", reason } };
      }
      return ended;
    }
    const built = await this.#prepared(
      session,
      this.#operationOf(run.id)[1],
      true,
      () => this.#build(session)
    );
    live.built = built;
    if (reply) {
      for (const toolCallId of state.started ?? []) {
        reply = withToolPart(reply, toolCallId, (part) => {
          const tool = toolOf(built.tools, built.overrides, part);
          return part.state === "input-available" &&
            !(tool && toolRecovery(tool) === "rerun")
            ? withOutcome(part, {
                ok: false,
                errorText: INTERRUPTED_TOOL_ERROR
              })
            : part;
        });
      }
    }
    const keep = reply && hasContent(reply) ? reply : undefined;
    const owner = ownerOf(keep?.metadata);
    const placed: PlacedTurn = keep
      ? {
          trigger: "tool-answer",
          continues: true,
          ...(owner !== undefined && { owner })
        }
      : {
          trigger: "submit-message",
          ...(state.parentId !== null && { questionId: state.parentId }),
          continues: false
        };
    await this.#commit(run, session, state.streamId ?? undefined, (put) => {
      if (keep && keep !== existing) {
        put(keep, { parentId: state.parentId ?? undefined });
      }
      run.checkpoint.set(PLACED_KEY, placed);
    });
    return placed;
  }

  // ── The model-and-tools loop ─────────────────────────────────────────────

  /**
   * The harness's `respond`: model calls and server tool calls, one step at
   * a time, until the turn ends or waits for an answer. Every model call
   * prepares the session's context and runs `beforeTurn`; every server
   * tool call runs as a durable step of the turn's run, so a reset never
   * runs a finished tool again.
   */
  async *#respond(
    call: ChatModelCall,
    turn: TurnContext
  ): AsyncGenerator<UIMessageChunk> {
    const { built, live } = turn;
    const { tools } = built;
    // The loop's own copy: the chat host builds its reply on the message
    // it was given as the stream goes, and this one must not change under
    // the loop (a step it would then read twice).
    const last = call.mode === "continue" ? call.messages.at(-1) : undefined;
    const continuing = last && structuredClone(last);
    const before = continuing ? call.messages.slice(0, -1) : [...call.messages];
    const messageId = continuing?.id ?? crypto.randomUUID();
    // A call a person refused is traced as a wrapped call traces it: the
    // tool's span with the refusal under it, in the turn that learns of it.
    // Only a refusal in the reply's last step: the model has not answered
    // it yet, whichever turn this is (the one its answer started, or a
    // later one when the answer was saved without a turn). Once the model
    // replied the refusal is in an earlier step and is not traced again.
    for (const part of continuing ? lastStep(continuing) : []) {
      if (
        isToolCallPart(part) &&
        ((part.state === "approval-responded" && !part.approval.approved) ||
          part.state === "output-denied")
      ) {
        this.#traceOf(turn).approval(
          toolNameOf(part),
          part.toolCallId,
          "denied"
        );
      }
    }
    // A reply that still holds an approved call the client runs, with no
    // result yet, waits for the client: the approval is not the call's
    // answer. The calls the harness runs are run, and the model is then
    // not asked (it would be asked without the call and answer past it);
    // the client's result continues the reply, once. Whose a call is, is
    // decided as it is for a result (`isClientCall`). A reply that also
    // holds an approved call its provider runs is sent on: only the
    // model's request carries that approval.
    const waitsOnClient = (message: UIMessage | undefined): boolean => {
      const approved = (message ? lastStep(message) : []).filter(
        (part): part is ToolCallPart =>
          isToolCallPart(part) &&
          part.state === "approval-responded" &&
          part.approval.approved
      );
      return (
        approved.some(
          (part) =>
            !part.providerExecuted && isClientCall(part, tools, built.overrides)
        ) && !approved.some((part) => part.providerExecuted)
      );
    };
    // It is a continuation all the same, and ends as one.
    if (waitsOnClient(continuing)) live.continued = true;
    let reply = continuing;
    live.reply = reply;
    live.storedParts = continuing?.parts.length ?? 0;
    let steps = 0;
    /** Whether this attempt made progress the transcript does not hold. */
    let progressed = false;
    let pendingModel = true;
    // The turn asked for structured output and its last model call ended
    // in tool calls: the answer is owed by a call that follows.
    let outputOwed = false;
    let started = false;
    // The reply begins when the host says its configuration is done and
    // the model call starts (the harness-backed Think says so between its
    // `beforeTurn` and `beforeStep`, where Think's own stream has
    // started): its `start` goes out then, ahead of the call's first
    // chunk, so a tab that comes back is offered the reply from that
    // moment, as on Think.
    let begun: { readonly metadata: unknown } | undefined;
    let onBegun: (() => void) | undefined;
    const begin = (writer: unknown) => {
      if (started || begun) return;
      begun = {
        metadata: this.#replyMetadata(turn, reply, { type: "start" }, writer)
      };
      onBegun?.();
    };
    const startAhead = (): UIMessageChunk => ({
      type: "start",
      messageId,
      ...(begun?.metadata !== undefined && { messageMetadata: begun.metadata })
    });
    let finish: UIMessageChunk = { type: "finish" };
    const stop = new AbortController();
    const signal = AbortSignal.any([call.signal, stop.signal]);
    /** `beforeTurn`'s answer for the first model call, when it ran ahead. */
    let ahead: PreparedAhead | undefined;
    /** Whether `beforeTurn` already ran for the calls the reply resumes. */
    let preparedResumed = false;
    // A platform transient (a storage blip, a lost connection) while
    // preparing a call is not the app's error: the turn is tried again
    // within its budget, as Think does, unless the app's classifier says
    // otherwise, as for a model call's failure.
    const unprepared = async (error: unknown): Promise<never> => {
      if (isPlatformTransientError(error)) {
        const kind = await this.#extensions.hook("classifyError", {
          error,
          session: turn.session,
          operationId: turn.operationId
        });
        if (kind === undefined || kind === "retry") {
          throw new ModelCallError("retry", error);
        }
      }
      throw error;
    };
    try {
      // A resumed call made to a tool only `beforeTurn` gives has no tool
      // until the hook runs again (after an eviction, or in a later turn):
      // the hook runs before the call does, however the answer came. Other
      // resumed calls keep their order (below): an answer submitted to the
      // harness itself runs its call first, as `submit` says.
      const resumed = continuing
        ? lastStep(continuing).filter(
            (part): part is ToolCallPart =>
              isToolCallPart(part) &&
              executorOf(part) === "turn" &&
              (part.state === "input-available" ||
                (part.state === "approval-responded" && part.approval.approved))
          )
        : [];
      if (continuing && resumed.length > 0) {
        const prepared = await this.#prepareCall(
          call,
          turn,
          [...before, continuing],
          continuing,
          steps,
          call.signal,
          undefined,
          begin
        )
          .catch((error: unknown) => {
            // The resumed calls never started: the failed turn keeps them
            // as they are (still approved), as on Think.
            live.unrun = new Set(resumed.map((part) => part.toolCallId));
            throw error;
          })
          .catch(unprepared);
        preparedResumed = true;
        // A hook that returned the request's messages chose them before
        // the resumed calls ran: it is asked again at the model call.
        if (prepared.config.messages === undefined) {
          ahead = { config: prepared.config, prepared: prepared.prepared };
        }
      }
      for (;;) {
        if (signal.aborted) return;
        // Read at every step, so a host that sets it from a turn's own
        // configuration (a `beforeTurn` before the first model call) holds.
        const maxSteps = this.#options.maxSteps ?? DEFAULT_MAX_STEPS;
        const action = nextAction(
          { streamId: undefined, pendingModel, steps },
          reply,
          (name, part) => answersHere(tools, name, part, built.overrides),
          maxSteps,
          // A turn that runs is not held by an approved call nobody here
          // runs (a sibling of the call whose answer continued the reply),
          // as on Think: the model is called, and the call stays as it is.
          // An approved call the client runs does hold it (above).
          waitsOnClient(reply)
        );
        if (action._tag === "call-model") {
          const chunks: UIMessageChunk[] = [];
          const stall = new AbortController();
          const calling = this.#modelCall(
            call,
            turn,
            reply ? [...before, reply] : before,
            reply,
            messageId,
            steps,
            AbortSignal.any([signal, stall.signal]),
            call.signal,
            ahead,
            begin,
            () => begun !== undefined
          ).catch(unprepared);
          ahead = undefined;
          if (!started) {
            if (!begun) {
              await Promise.race([
                new Promise<void>((resolve) => {
                  onBegun = resolve;
                }),
                calling.then(
                  () => {},
                  () => {}
                )
              ]);
              onBegun = undefined;
            }
            if (begun && !signal.aborted) {
              const start = startAhead();
              started = true;
              chunks.push(start);
              yield start;
            }
          }
          let model: Awaited<typeof calling>;
          try {
            model = await calling;
          } catch (error) {
            if (error instanceof StoppedBeforeModelCall) return;
            throw error;
          }
          // The reply's parts as they stand before this call's chunks.
          const held = [...(reply?.parts ?? [])];
          // An error the model streamed in band, if it sent one.
          let inBand: Error | undefined;
          const stallTimeoutMs =
            this.#options.recovery?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
          try {
            for await (const made of untilAborted(
              iterateWithStallWatchdog(model.stream, stallTimeoutMs, () =>
                stall.abort(
                  new ChatStreamStalledError(
                    chatStreamStalledMessage(stallTimeoutMs)
                  )
                )
              ),
              signal
            )) {
              // A call made under a name this turn overrides records who
              // runs it: that is fixed now, whatever a later turn's tools
              // are. It is in the turn's stream and in the stored reply.
              const chunk = withExecutor(made, built.overrides);
              if (chunk.type === "start") {
                if (started) continue;
                started = true;
              } else if (chunk.type === "finish") {
                // After its refusal the SDK calls the step's finish an
                // error; a kept reply's finish is the model's own.
                const refused = keptWithoutRequiredCall(model.error(), chunks)
                  ? refusedFinish(model.error())
                  : undefined;
                finish =
                  refused !== undefined
                    ? ({ ...chunk, finishReason: refused } as typeof chunk)
                    : chunk;
                continue;
              } else if (chunk.type === "error" || chunk.type === "abort") {
                // The model's error is thrown below, out of band. Nothing
                // after it is read: a provider may leave its stream open
                // after an error, and leaving the loop cancels the read.
                if (chunk.type === "error") {
                  // A reply the SDK refused only for the call it did not
                  // make is kept (below): what follows its error is the
                  // step's finish, which is read.
                  if (keptWithoutRequiredCall(model.error(), chunks)) continue;
                  inBand = new Error(chunk.errorText);
                }
                break;
              }
              // A call the reply already held before this model call,
              // sent again under its id (a provider replaying an earlier
              // round trip, #1404), is not a new call: it is dropped, so
              // the call it repeats keeps its state and its outcome.
              if (isReplayChunk(held, chunk as StreamChunkData)) continue;
              chunks.push(chunk);
              live.hideReasoning = model.hideReasoning;
              if (model.hideReasoning && chunk.type.startsWith("reasoning")) {
                continue;
              }
              yield chunk;
              // Each call the model made, for the turn's span.
              // One whose input did not parse is a call too.
              if (
                chunk.type === "tool-input-available" ||
                chunk.type === "tool-input-error"
              ) {
                live.toolCalls = (live.toolCalls ?? 0) + 1;
              }
              // As on Think, whose stream asks for an approval right after
              // the call: the request goes out now, while the reply still
              // streams, so a tab can decide before the reply ends.
              if (
                chunk.type === "tool-input-available" &&
                chunk.providerExecuted !== true
              ) {
                const request = await this.#approvalRequest(
                  call,
                  turn,
                  reply?.id ?? messageId,
                  chunk,
                  reply
                );
                if (request) {
                  chunks.push(request);
                  yield request;
                }
              }
            }
          } catch (error) {
            // The watchdog ends a silent stream by throwing: that is the
            // stall, handled below. Anything else is not the model's.
            if (!stall.signal.aborted) throw error;
          }
          if (signal.aborted) return;
          const stalled = stall.signal.aborted;
          const erred = stalled
            ? stall.signal.reason
            : (model.error() ?? inBand);
          // A stream that just ends, with no error and no stop, is not a
          // finished step unless the provider said so: transport EOF is not
          // the model's finish. It is an interruption, as a stall is.
          // The SDK's own complaint about a step that produced nothing is
          // that same ending, when the stream was cut before any output.
          const cutOff =
            !stalled &&
            model.cutOff() &&
            (erred === undefined || NoOutputGeneratedError.isInstance(erred));
          // Tried again at once, as a stall is: nothing is gained by waiting.
          const thrown = cutOff
            ? new ChatStreamStalledError(
                "The model's stream ended before its finish signal."
              )
            : erred;
          // A reply without the tool call its tool choice asked for is the
          // model's reply all the same, as it was before the AI SDK began
          // to refuse it (newer 7.x releases throw at the step's end): it
          // is kept, and the turn's own rules judge it.
          const failure =
            !stalled && keptWithoutRequiredCall(thrown, chunks)
              ? undefined
              : thrown;
          if (failure === undefined || stalled || cutOff) {
            this.#failedWith.delete(turn.run.id);
            if (turn.run.checkpoint.get(FAILED_WITH_KEY) != null) {
              turn.run.checkpoint.set(FAILED_WITH_KEY, null);
            }
          } else {
            this.#failedWith.set(turn.run.id, failure);
            turn.run.checkpoint.set(FAILED_WITH_KEY, boundedFailure(failure));
          }
          if (failure !== undefined) {
            // What the failed call streamed is part of the reply kept.
            const streamed = await continued(reply, chunks);
            if (streamed) live.reply = settledPartial(streamed);
            // A stall is an interruption: the next attempt continues. The
            // app hears of it first, as Think publishes it, so a stop it
            // answers with is the turn's end.
            if (stalled) {
              this.#cut.add(turn.operationId);
              this.#chatHosts.get(turn.session)?.emit?.("chat:stream:stalled", {
                requestId: turn.operationId,
                timeoutMs: stallTimeoutMs
              });
              throw new ModelCallError("retry", failure);
            }
            // So is a stream cut off before its finish: the next attempt
            // continues from what it streamed.
            if (cutOff) {
              this.#cut.add(turn.operationId);
              throw new ModelCallError("retry", failure);
            }
            try {
              await this.#extensions.hook("onError", {
                error: failure,
                session: turn.session,
                operationId: turn.operationId
              });
            } catch (error) {
              console.error("ThinkHarness onError hook failed", error);
            }
            // The app's classifier decides first; without one, a platform
            // transient (a lost connection) is tried again.
            const kind =
              (await this.#extensions.hook("classifyError", {
                error: failure,
                session: turn.session,
                operationId: turn.operationId
              })) ?? defaultErrorClass(failure);
            if (kind === "context-overflow" && progressed) {
              // This attempt ran model calls or tools the transcript does
              // not hold yet: make room, then continue from what it
              // streamed, as after an interruption, so nothing runs twice.
              // A host with its own overflow rule decides (a stopped turn,
              // or one that doesn't recover overflows, isn't compacted).
              const hooks = this.#options.hooks;
              if (hooks?.onContextOverflow) {
                const room = await hooks.onContextOverflow({
                  session: turn.session,
                  operationId: turn.operationId,
                  signal
                });
                // Declined: the turn ends here, not in another overflow
                // round the chat host would ask the same rule about.
                if (!room) throw new ModelCallError("fail", failure);
                throw new ModelCallError("retry", failure);
              }
              try {
                await this.#handle(turn.session).compact();
              } catch (error) {
                console.warn(
                  "ThinkHarness could not compact the session",
                  error
                );
              }
              throw new ModelCallError("retry", failure);
            }
            // A failure worth another try, after part of the reply was
            // streamed, hands the reply to recovery as a stall does: the
            // attempt that follows was not this one's. A call that failed
            // before it streamed anything is tried again inside the turn,
            // and whoever follows hears that reply through to its end.
            if (kind === "retry" && (streamed?.parts.length ?? 0) > 0) {
              this.#cut.add(turn.operationId);
            }
            throw new ModelCallError(kind, failure);
          }
          reply = await continued(reply, chunks);
          if (!reply) throw new Error("The model call produced no message");
          // What the host said of a call whose approval was asked in the
          // stream is kept on the call, as when it is asked at its turn.
          for (const chunk of chunks) {
            if (chunk.type !== "tool-approval-request") continue;
            const { stored } = this.#describedApproval(chunk.toolCallId);
            if (stored.descriptor === undefined) continue;
            reply = withToolPart(
              reply,
              chunk.toolCallId,
              (toolPart) =>
                // SAFETY: an approval-requested part, with its descriptor.
                ({
                  ...toolPart,
                  approval: { ...toolPart.approval, ...stored }
                }) as ToolCallPart
            );
          }
          live.reply = reply;
          progressed = true;
          steps += 1;
          // A call whose input the model began and did not finish was
          // never made: nothing ran, so it is no reason for another step.
          pendingModel = lastStep(reply).some(
            (part) =>
              isToolCallPart(part) &&
              !part.providerExecuted &&
              part.state !== "input-streaming"
          );
          // The answer, not a tool call: its structured output, if asked.
          // Parsed once the step is reported, as Think reports a step whose
          // output then fails to parse.
          let parsed: { value: unknown } | { error: unknown } | undefined;
          outputOwed = model.output !== undefined && pendingModel;
          if (!pendingModel && model.output) {
            try {
              parsed = { value: await model.output() };
            } catch (error) {
              parsed = { error };
            }
          }
          await this.#extensions.hook("onStepFinish", {
            session: turn.session,
            operationId: turn.operationId,
            step: steps - 1,
            message: reply,
            finishReason:
              finish.type === "finish" ? finish.finishReason : undefined,
            usage: await model.usage(),
            record: await model.record()
          });
          if (parsed && "error" in parsed) {
            throw new ModelCallError("fail", parsed.error);
          }
          if (parsed) {
            // The value the schema produced goes to this isolate's caller as
            // it is. Its JSON, kept for a caller across a restart, only when
            // it has one (a transform may make a bigint).
            let json: TaskJson | undefined;
            try {
              json = asJson(parsed.value) as TaskJson;
            } catch {
              json = undefined;
            }
            if (json !== undefined) {
              // The output shares the run result's size bound: past its own
              // bound the turn fails, naming the size, before it settles.
              // UTF-8, as the run's result is measured.
              const bytes = byteLength(JSON.stringify(json) ?? "");
              if (bytes > MAX_OUTPUT_BYTES) {
                throw new ModelCallError(
                  "fail",
                  new Error(
                    `Structured output is ${bytes} bytes; an operation's output holds at most ${MAX_OUTPUT_BYTES}`
                  )
                );
              }
              live.output = json;
              const placed = turn.run.checkpoint.get<Placed>(PLACED_KEY);
              if (placed && !("ended" in placed)) {
                turn.run.checkpoint.set(PLACED_KEY, {
                  ...placed,
                  output: json
                });
              }
            }
            live.outputValue = parsed.value;
          }
          continue;
        }
        if (action._tag === "run-tools" && reply) {
          // A tab's answer continued by the shared dispatch (an approval
          // sent over the socket): `beforeTurn` runs before the answered
          // calls do, as Think runs it before the model call that executes
          // them. A hook that fails leaves them unrun; its answer serves
          // the model call after. An answer submitted to the harness
          // itself runs its call first, as `submit` says, unless the call
          // is a `beforeTurn` tool's (prepared above).
          if (
            live.toolAnswer &&
            !started &&
            steps === 0 &&
            ahead === undefined &&
            !preparedResumed
          ) {
            const unrun = action.calls;
            const prepared = await this.#prepareCall(
              call,
              turn,
              [...before, reply],
              reply,
              steps,
              call.signal,
              undefined,
              begin
            )
              .catch((error: unknown) => {
                // The answered calls never started: the failed turn keeps
                // them as they are (still approved), as on Think.
                live.unrun = new Set(unrun.map((part) => part.toolCallId));
                throw error;
              })
              .catch(unprepared);
            // A hook that returned the request's messages chose them
            // before the answered calls ran: it is asked again at the
            // model call, with their results, as every later call asks.
            if (prepared.config.messages === undefined) {
              ahead = { config: prepared.config, prepared: prepared.prepared };
            }
          }
          // The reply starts before the calls run, with the metadata the
          // hook gave, whether it was prepared here or before the loop.
          if (!started && begun && !signal.aborted) {
            started = true;
            yield startAhead();
          }
          // Calls answered before this operation's first model call (an
          // approval's continuation) count as its first step's.
          live.hookStep = Math.max(0, steps - 1);
          const tooled = this.#runTools(
            call,
            turn,
            reply,
            action.calls,
            signal
          );
          for (;;) {
            const next = await tooled.next();
            if (next.done) {
              reply = next.value;
              break;
            }
            yield next.value;
          }
          live.reply = reply;
          progressed = true;
          continue;
        }
        // The model's answer ended the turn, or it waits for a client (an
        // approval, a client tool): the host may still fail it, as Think
        // fails a structured turn whose stream ended without its answer.
        if (action._tag === "end" && outputOwed) {
          // As the AI SDK answers a structured call whose last step was
          // tool calls: the turn reached its step limit before an answer.
          throw new ModelCallError(
            "fail",
            new NoOutputGeneratedError({
              message:
                "No output generated: the turn reached its step limit after a tool call."
            })
          );
        }
        if (action._tag === "end" || action._tag === "await-input") {
          try {
            await this.#options.hooks?.beforeTurnEnd?.({
              session: turn.session,
              operationId: turn.operationId,
              ...(reply && { message: reply })
            });
          } catch (error) {
            throw new ModelCallError("fail", error);
          }
        }
        // The reply's finish: the host may add metadata to it once, here,
        // where the loop knows no model call follows.
        const extra = await this.#options.hooks?.finishMetadata?.({
          session: turn.session,
          operationId: turn.operationId
        });
        if (extra && finish.type === "finish") {
          finish = {
            ...finish,
            messageMetadata: {
              ...(finish.messageMetadata as
                | Record<string, unknown>
                | undefined),
              ...extra
            }
          };
        }
        yield finish;
        return;
      }
    } finally {
      stop.abort(new Error("The turn's stream ended"));
    }
  }

  /**
   * How a model call's request is truncated, from the session's
   * `truncationStep`: older messages cut at the operation's cutoff, and
   * older tool results after conversion, as Think sends them. Unset, both
   * return what they are given.
   */
  async #truncation(
    session: ThinkSessionId,
    turn: TurnContext,
    history: readonly UIMessage[]
  ): Promise<{
    cut(messages: UIMessage[]): UIMessage[];
    cutResults(models: ModelMessage[], messages: UIMessage[]): ModelMessage[];
  }> {
    const step = await resolve(this.#options.truncationStep, session);
    if (step === undefined) {
      return { cut: (messages) => messages, cutResults: (models) => models };
    }
    const key = runIdOf(session, turn.operationId);
    // The operation's first call sets the cutoff; a later call extends
    // that request with the operation's own messages, as one AI SDK call's
    // steps do. It is set again when the message it starts at moved.
    let kept = this.#cutoffs.get(key);
    if (kept === undefined || history[kept.index]?.id !== kept.firstKeptId) {
      const index = Math.max(
        0,
        history.length - truncationKeepRecent(history.length, step)
      );
      kept = { index, firstKeptId: history[index]?.id };
      this.#cutoffs.set(key, kept);
    }
    const { index } = kept;
    // Recent: what is at or after the cutoff, and whatever the request
    // adds after the transcript (a reminder of its own).
    const recent = (messages: readonly UIMessage[]) =>
      Math.max(0, messages.length - index);
    return {
      cut: (messages) =>
        truncateOlderMessages(messages, {
          keepRecent: recent(messages),
          toolOutputs: false
        }) as UIMessage[],
      cutResults: (models, messages) =>
        truncateOlderToolResults(models, messages, {
          keepRecent: recent(messages)
        })
    };
  }

  /**
   * What a model call is sent, and what `beforeTurn` chose for it: the
   * session's context prepared, the request cut, the hook run. `ahead` is
   * the hook's answer when it already ran for this call (before an
   * answered tool call the response starts with): it is not asked again.
   */
  async #prepareCall(
    call: ChatModelCall,
    turn: TurnContext,
    history: UIMessage[],
    existing: UIMessage | undefined,
    step: number,
    stopSignal: AbortSignal,
    ahead?: PreparedAhead,
    /** The hook context's `begin`: the host says the model call starts. */
    begin?: (writer: unknown) => void
  ) {
    const { session, operationId, built } = turn;
    const { tools } = built;
    const hooks = this.#options.hooks;
    // Every call prepares the session's context. The call that starts a
    // turn records on its user message the prompt it is sent with and any
    // remind block that changed; every call sends the transcript as a
    // projection of those records, so earlier turns go out unchanged. A
    // change that cannot be recorded (a continuation, or a regeneration
    // from an answered message) rides on this request alone.
    const context = this.#context(session);
    let contextSystem = "";
    let recordSent: PreparedTurn["recordSent"] | undefined;
    let blockReminder: string | null = null;
    let request = history;
    let optionsSystem = built.system;
    let prepared: PreparedTurn | undefined;
    if (context) {
      // Prepared once: a call whose hook ran ahead keeps that preparation.
      if (ahead?.prepared) {
        prepared = ahead.prepared;
      } else {
        await this.#remindBlocks(context, built.remind);
        prepared = await context.prepareTurn({
          messages: history,
          // A call after an interruption is sent as the first attempt was.
          retry: call.attempt > 1 && step === 0
        });
      }
      contextSystem = prepared.system;
      recordSent = prepared.recordSent;
      blockReminder = prepared.reminder;
      request = withReminder(
        asUIMessages(await context.project(history)),
        prepared.reminder
      );
    }
    if (!context) {
      // Without a context a remind section has nowhere to be recorded, so
      // it is system text like the others, in its place.
      optionsSystem = built.allSections;
    }
    const system = joinSystem(optionsSystem, contextSystem);
    // Older messages are cut before `beforeTurn` sees them, as in Think.
    // The cutoff counts the stored transcript, so a reminder carried as a
    // message of its own does not move it.
    const keep = await this.#truncation(session, turn, history);
    request = keep.cut(request);
    const body = call.body as Record<string, unknown> | undefined;
    // The request as the model is sent it.
    const asSent = this.#options.providerMessage;
    // While the hook runs, the results so far are shown by the tools the
    // last call had, `beforeTurn` tools included: those made them.
    let made: { tools: ToolSet; overrides: Map<string, Override> } | undefined =
      { tools: { ...tools }, overrides: new Map(built.overrides) };
    const convert = async (sent: UIMessage[]): Promise<ModelMessage[]> =>
      keep.cutResults(
        await convertToModelMessages(
          (asSent
            ? withThrownErrors(sent, turn.live.thrown).map(asSent)
            : withThrownErrors(sent, turn.live.thrown)
          ).map(withoutApprovedUnrun),
          {
            tools: toolsForResults(
              made?.tools ?? tools,
              made?.overrides ?? built.overrides,
              sent
            ),
            ignoreIncompleteToolCalls: true
          }
        ),
        sent
      );
    // Each call starts from the turn's own tools: a tool `beforeTurn` gave
    // an earlier call is withdrawn unless the hook gives it again.
    restoreTurnTools(built);
    const shown = request;
    if (!ahead) turn.live.continued = existing !== undefined;
    const config =
      ahead?.config ??
      (await hooks?.beforeTurn?.({
        session,
        operationId,
        step,
        continuation: existing !== undefined,
        messages: request,
        // The host's own copy: what it does to it changes nothing sent.
        modelMessages: () => convert(shown),
        system,
        tools: Object.keys(tools),
        // A copy: a hook that edits it does not change what is offered.
        toolSet: { ...tools },
        signal: stopSignal,
        begin: (writer) => begin?.(writer),
        origin: {
          attempt: call.attempt,
          mode: call.mode,
          trigger: call.trigger,
          // Known since the run's input was in hand: not read again.
          web: turn.live.dispatched === true
        },
        // The request body is read from the run's input, where it is kept
        // once, not copied into the placement.
        ...(body !== undefined && { body })
      })) ??
      {};
    // Keep the same object: the model call, approval checks and execution
    // all read this turn's build. Never mutate the session's extension tools.
    applyTurnTools(built, config.tools);
    made = undefined;
    return {
      context,
      prepared,
      recordSent,
      blockReminder,
      request,
      system,
      keep,
      convert,
      config
    };
  }

  /**
   * A stream part's metadata for the reply: the host's writer's, and on
   * `start` the participant who started the turn (who runs its client
   * tools). A reply this call continues keeps the keys it has: a `start`
   * only adds new ones (as Think stamps a recovery continuation).
   */
  #replyMetadata(
    turn: TurnContext,
    existing: UIMessage | undefined,
    part: { readonly type: string },
    writer: unknown
  ): Record<string, unknown> | undefined {
    const owner = turn.placed.owner;
    const own =
      part.type === "start" && owner !== undefined ? { owner } : undefined;
    // SAFETY: the writer is the turn config's `messageMetadata`.
    let host = (
      writer as
        | ((options: {
            readonly part: { readonly type: string };
          }) => Record<string, unknown> | undefined)
        | undefined
    )?.({ part });
    const kept = existing?.metadata;
    if (host && part.type === "start" && kept && typeof kept === "object") {
      host = Object.fromEntries(
        Object.entries(host).filter(([key]) => !Object.hasOwn(kept, key))
      );
    }
    return host === undefined ? own : { ...host, ...own };
  }

  /**
   * One model call: the session's context prepared, `beforeTurn` run, and
   * the call streamed as UI message chunks.
   */
  async #modelCall(
    call: ChatModelCall,
    turn: TurnContext,
    history: UIMessage[],
    existing: UIMessage | undefined,
    messageId: string,
    step: number,
    signal: AbortSignal,
    /**
     * The operation's own signal: a stop aborts it; a stall, and the end of
     * this response, do not.
     */
    stopSignal: AbortSignal,
    /** `beforeTurn`'s answer, when it ran ahead of this call. */
    ahead?: PreparedAhead,
    /** The hook context's `begin`. */
    begin?: (writer: unknown) => void,
    /** Whether the reply's `start` went out ahead of this call's own. */
    startSent?: () => boolean
  ): Promise<{
    readonly stream: AsyncIterable<UIMessageChunk>;
    /**
     * Whether the call's reasoning stays out of the turn's stream: the
     * loop's own reply keeps it, for the next call (a provider's signed
     * reasoning), as the AI SDK keeps it between steps.
     */
    readonly hideReasoning: boolean;
    readonly error: () => unknown;
    /**
     * Whether the provider's stream closed without its `finish` part: the
     * model did not say the step was over (#2704).
     */
    readonly cutOff: () => boolean;
    /** The call's token usage, once its stream ended. */
    readonly usage: () => Promise<LanguageModelUsage | undefined>;
    /** The AI SDK's record of the call's one step, once its stream ended. */
    readonly record: () => Promise<unknown>;
    /** The call's parsed structured output, when `output` asked for one. */
    readonly output?: () => Promise<unknown>;
  }> {
    const { session, operationId, built } = turn;
    const { tools } = built;
    const prepared = await this.#prepareCall(
      call,
      turn,
      history,
      existing,
      step,
      stopSignal,
      ahead,
      begin
    );
    const {
      context,
      recordSent,
      blockReminder,
      system,
      keep,
      convert,
      config
    } = prepared;
    let { request } = prepared;
    // A turn stopped while it was being prepared (its `beforeTurn` was
    // still running) does not ask the model.
    if (stopSignal.aborted) throw new StoppedBeforeModelCall();
    const model = config.model ?? (await resolve(this.#options.model, session));
    if (model === undefined) throw new Error("ThinkHarness has no model");
    const offered = modelTools(tools, config.activeTools);
    const effectiveSystem = config.system ?? system;
    const causes: PrefixChangeCause[] = [];
    if (context && recordSent) {
      // What this request sends, now that `beforeTurn` chose it: a change
      // in the tools from the last turn's reaches the model once, as a
      // notice after the user message. The blocks were prepared above.
      // A stored system message is sent with the instructions (below), so
      // it is part of the prefix: a new one is a changed system prompt. A
      // session with none hashes as before.
      // Read as the request is sent: a stored message the host sends in
      // another role (`providerMessage`) is not part of the instructions.
      const asSent = this.#options.providerMessage;
      const stored = (
        config.messages ??
        request.map((message) => asSent?.(message) ?? message)
      ).flatMap((message) => {
        if (message.role !== "system") return [];
        const text =
          "parts" in message
            ? message.parts
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("")
            : message.content;
        return text.length > 0 ? [text] : [];
      });
      const tooled = await recordSent(
        await toolFingerprint(tools, Object.keys(offered)),
        await textHash(withNotes(effectiveSystem, stored) ?? "")
      );
      if (tooled.changed) {
        request = keep.cut(
          withReminder(
            asUIMessages(await context.project(history)),
            [blockReminder, tooled.reminder].filter(Boolean).join("\n\n") ||
              null
          )
        );
        causes.push({ kind: "tools", ...tooled.changed });
      }
      if (tooled.system) causes.push({ kind: "system" });
    }
    const rewrites = this.#rewrites.get(session);
    if (rewrites) {
      this.#rewrites.delete(session);
      for (const operation of rewrites) {
        causes.push({ kind: "messages", operation });
      }
    }
    if (causes.length > 0) {
      this.#events.emit(session, {
        type: "prefix-changed",
        operationId,
        causes
      });
    }
    // Messages a `beforeTurn` returned are sent as returned.
    const messages: ModelMessage[] =
      config.messages ?? (await convert(request));
    // A request never ends in an assistant message (a prefill).
    if (
      config.messages === undefined &&
      messages.at(-1)?.role === "assistant"
    ) {
      messages.push({ role: "user", content: CONTINUE_CHECKPOINT_PROMPT });
    }
    // The AI SDK takes system text as instructions and refuses it among
    // the messages. A stored system message (the note `reset(handoff)`
    // leaves, one an app appended) is sent with the instructions, after the
    // session's own, so it never leaves the session unable to answer.
    const notes = messages.flatMap((message) =>
      message.role === "system" && message.content.length > 0
        ? [message.content]
        : []
    );
    // Every system message leaves the messages, an empty one too (it adds
    // nothing to the instructions, and the SDK would refuse it as well).
    const kept = messages.some((message) => message.role === "system")
      ? messages.filter((message) => message.role !== "system")
      : messages;
    // A transcript that held no user message beside them (a handoff note
    // alone, continued) still opens with a message to answer, the one a
    // continued reply gets: in the first request and in each one after a
    // tool ran, which holds only the reply's own steps.
    const sent: ModelMessage[] =
      kept.length < messages.length &&
      !kept.some((message) => message.role === "user")
        ? [{ role: "user", content: CONTINUE_CHECKPOINT_PROMPT }, ...kept]
        : kept;
    const instructions = withNotes(effectiveSystem, notes);
    let modelError: unknown;
    // Traced natively: the model call and each tool run are spans. What
    // `beforeTurn` set for telemetry wins over the harness's own naming.
    const settings = config.callSettings as
      | {
          telemetry?: Record<string, unknown>;
          experimental_telemetry?: Record<string, unknown>;
        }
      | undefined;
    const { telemetry } = this.#telemetryOf(
      turn,
      settings?.telemetry ?? settings?.experimental_telemetry
    );
    // Traced natively, as one multi-step call is: ONE operation span for
    // the attempt; each model call is a `chat` span under it, and so is
    // each tool run. It is described from the attempt's first model call.
    // What `beforeTurn` set for telemetry names the span when the model
    // call is the attempt's first use of it (the usual case).
    const trace = this.#traceOf(turn, telemetry);
    if (!turn.live.described) {
      turn.live.described = true;
      // SAFETY: the call's arguments, as the span is described from.
      trace.describe({
        ...config.callSettings,
        ...telemetry,
        model,
        messages: sent,
        tools: offered,
        ...(instructions !== undefined &&
          instructions.length > 0 && { system: instructions }),
        // The request settings the call is made with, as it is made.
        ...(config.maxOutputTokens !== undefined && {
          maxOutputTokens: config.maxOutputTokens
        }),
        ...(config.temperature !== undefined && {
          temperature: config.temperature
        })
      } as never);
    }
    const provider = { asked: false, finished: false };
    const result = trace.run(() =>
      streamText({
        // First, so none of the harness's own arguments below is overridden.
        ...config.callSettings,
        ...telemetry,
        model: stoppedBy(trace.model(model), signal, provider),
        ...(instructions !== undefined &&
          instructions.length > 0 && { system: instructions }),
        messages: sent,
        tools: offered,
        ...(config.toolChoice !== undefined && {
          toolChoice: config.toolChoice
        }),
        ...(config.providerOptions !== undefined && {
          providerOptions: config.providerOptions
        }),
        ...(config.maxOutputTokens !== undefined && {
          maxOutputTokens: config.maxOutputTokens
        }),
        ...(config.temperature !== undefined && {
          temperature: config.temperature
        }),
        // SAFETY: the AI SDK's own output spec, as `beforeTurn` gave it.
        ...(config.output !== undefined && { output: config.output as never }),
        stopWhen: stepCountIs(1),
        // The stop goes to the provider's call (`stoppedBy`), not to the
        // SDK: newer AI SDK 7 releases reject their result promises at an
        // abort, one of them with nobody to handle it, which a deployed
        // Worker logs as an exception at every stop. The harness stops
        // reading the reply itself (`untilAborted`).
        onError: ({ error }) => {
          modelError ??= error;
          // The attempt's span ends failed unless a later call finishes.
          turn.live.failure = modelError;
        }
      })
    );
    const live = turn.live;
    /**
     * The call's totals, for the attempt's span. Read only once the turn
     * has taken the call's stream to its end: the result's `usage` and
     * `finishReason` each start a reader of their own, which would pull
     * the model's output ahead of the reply (a paused reply included).
     */
    const counted = (usage: LanguageModelUsage): LanguageModelUsage => {
      const totals = (live.traced ??= {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0
      });
      totals.inputTokens += usage.inputTokens ?? 0;
      totals.outputTokens += usage.outputTokens ?? 0;
      totals.totalTokens += usage.totalTokens ?? 0;
      // The details a call reported, summed as the turn's span had them.
      const details = usageDetails(usage);
      for (const key of [
        "cacheReadTokens",
        "cacheWriteTokens",
        "reasoningTokens"
      ] as const) {
        const value = details[key];
        if (typeof value === "number") {
          totals[key] = (totals[key] ?? 0) + value;
        }
      }
      // A call that finished well ends an earlier call's failure (a
      // retry); one whose stream carried an error is the failure.
      live.failure = modelError;
      // Read only for a span somebody will see.
      if (trace.traced)
        void Promise.resolve(result.finishReason).then(
          (finishReason) => {
            totals.finishReason = finishReason;
          },
          () => {}
        );
      return usage;
    };
    // The result's own method, which AI SDK 6 and 7 both have.
    const stream = result.toUIMessageStream({
      originalMessages: [] as UIMessage[],
      generateMessageId: () => messageId,
      onError: createToolCallErrorText(),

      // The participant who started the turn runs its client tools.
      messageMetadata: ({ part }) =>
        // The start that went out ahead carried it: not asked twice.
        part.type === "start" && startSent?.()
          ? undefined
          : this.#replyMetadata(
              turn,
              existing,
              // After its refusal of a reply that made no required call
              // the SDK calls the finish an error: a kept reply's finish
              // carries the model's own reason here too.
              part.type === "finish" && refusedFinish(modelError) !== undefined
                ? ({
                    ...part,
                    finishReason: refusedFinish(modelError)
                  } as typeof part)
                : part,
              config.messageMetadata
            )
    });
    return {
      hideReasoning: config.sendReasoning === false,
      stream: (async function* () {
        try {
          for await (const chunk of stream) yield chunk;
        } catch (error) {
          modelError ??= error;
          // A stream that breaks part way fails the attempt's span: also
          // when the turn is then tried again in a new attempt, which has
          // a span of its own.
          turn.live.failure = modelError;
        }
      })(),
      error: () => modelError,
      cutOff: () => provider.asked && !provider.finished,
      ...(config.output !== undefined && {
        output: () => Promise.resolve(result.output as unknown)
      }),
      // A failed call may have none; the step goes on without it.
      usage: () =>
        Promise.resolve(result.usage).then(counted, (error: unknown) => {
          live.failure = modelError ?? error;
          return undefined;
        }),
      // A failed call may have none either.
      record: () =>
        Promise.resolve(result.steps).then(
          (steps) => steps.at(-1),
          () => undefined
        )
    };
  }

  /**
   * A tool call's `invoke`: each call is a recorded step under the calling
   * one (`<parent>/<n>`), so a call that runs again after a reset gets the
   * results its earlier calls recorded, in order. It runs the tool hooks
   * and the tool's recovery rule, as a call from the model does. A call
   * that needs approval parks the calling tool instead (`scope.park`): the
   * calls made so far are kept, and when the approval is given the calling
   * tool runs again from the top, answered from them, and the approved
   * call runs.
   */
  #invoker(
    turn: TurnContext,
    stepIndex: number,
    tools: ToolSet,
    messages: ModelMessage[],
    parent: string,
    scope: InvokeScope
  ): ToolInvoke {
    const { run, session, operationId } = turn;
    const maxAttempts =
      this.#options.recovery?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    let invoked = 0;
    return async (toolName, input) => {
      const toolCallId = `${parent}/${++invoked}`;
      scope.signal.throwIfAborted();
      const key = await callKey(toolName, input);
      const kept: KeptOutcome | undefined = Object.hasOwn(
        scope.seed,
        toolCallId
      )
        ? scope.seed[toolCallId]
        : undefined;
      if (kept) {
        scope.made[toolCallId] = kept;
        // Kept for another call at this position: that one's, not this.
        if (kept.call !== undefined && kept.call !== key) {
          return { ok: false, errorText: DIVERGED_CALL_ERROR };
        }
        return givenOutcome(kept);
      }
      // Still running at the park and never settled: what it did is
      // unknown. Only a tool safe to rerun runs again.
      if (
        scope.unknown?.has(toolCallId) &&
        !isAncestorOf(toolCallId, scope.approved?.toolCallId)
      ) {
        const known = Object.hasOwn(tools, toolName)
          ? tools[toolName]
          : undefined;
        if (!known || toolRecovery(known) !== "rerun") {
          const interrupted: KeptOutcome = {
            ok: false,
            errorText: PARK_CUT_ERROR,
            call: key
          };
          scope.made[toolCallId] = interrupted;
          scope.provisional.add(toolCallId);
          return givenOutcome(interrupted);
        }
      }
      // Parked: the calling tool is aborted; nothing after it runs.
      if (scope.parked) throw new Error(PARKED_ERROR);
      const tool = Object.hasOwn(tools, toolName) ? tools[toolName] : undefined;
      if (!tool || !isServerTool(tools, toolName)) {
        return { ok: false, errorText: `Tool "${toolName}" is not available.` };
      }
      if (!callableBy(tool, "code")) {
        return {
          ok: false,
          errorText: `Tool "${toolName}" can't be called from another tool.`
        };
      }
      // A script's input is checked against the tool's schema, as the AI
      // SDK checks the model's.
      if (tool.inputSchema !== undefined) {
        const checked = await asSchema(tool.inputSchema).validate?.(input);
        if (checked && !checked.success) {
          return {
            ok: false,
            errorText: `Invalid input for tool "${toolName}": ${checked.error.message}`
          };
        }
        if (checked) input = checked.value;
      }
      // The approval is for this exact call: the same position, tool and
      // input. A rerun that calls something else there asks again.
      const approved = scope.approved;
      if (
        approved?.toolCallId !== toolCallId ||
        approved.toolName !== toolName ||
        JSON.stringify(asJson(approved.input)) !== JSON.stringify(asJson(input))
      ) {
        const needsApproval =
          (await this.#options.toolApproval?.({
            session,
            toolName,
            toolCallId,
            input
          })) ||
          (await toolNeedsApproval(tool, input, { toolCallId, messages }));
        if (needsApproval) {
          // The call that needs the approval is this one, made inside
          // another tool: its own name and id are what is traced.
          this.#traceOf(turn).approval(toolName, toolCallId, "requested");
          scope.parked = { toolCallId, toolName, input };
          scope.park();
          scope.parking.abort(new Error(PARKED_ERROR));
          throw new Error(PARKED_ERROR);
        }
      } else {
        // The approval a person gave was for this call.
        this.#traceOf(turn).approval(toolName, toolCallId, "approved");
      }
      const step = journalled(
        run,
        `tool:${stepIndex}:${toolCallId}`,
        // SAFETY: an outcome is the tool's JSON result or its error text,
        // as the transcript stores it.
        (async ({ attempt, signal }: TaskStepAttempt): Promise<KeptOutcome> => {
          if (
            attempt > 1 &&
            (toolRecovery(tool) === "report" || attempt - 1 >= maxAttempts)
          ) {
            return { ok: false, errorText: INTERRUPTED_TOOL_ERROR };
          }
          let runInput = input;
          // What the hooks are told of the call beside its input.
          const around = {
            step: turn.live.hookStep ?? 0,
            messages,
            signal
          };
          const thrown: { error?: unknown } = {};
          const decision = await this.#extensions.hook("beforeToolCall", {
            session,
            operationId,
            toolCallId,
            toolName,
            input,
            attempt,
            ...around
          });
          let outcome: ToolOutcome;
          if (decision?.action === "block") {
            outcome = { ok: false, errorText: decision.reason };
          } else if (decision?.action === "substitute") {
            outcome = { ok: true, output: asJson(decision.output) };
          } else {
            if (decision?.action === "run" && decision.input !== undefined) {
              runInput = decision.input;
            }
            outcome = await executeTool(
              this.#tracedTool(toolName, tool),
              runInput,
              {
                toolCallId,
                messages,
                // A park aborts every tool under the calling one, nested too.
                abortSignal: AbortSignal.any([
                  signal,
                  scope.signal,
                  scope.parking.signal
                ]),
                onPreliminary: () => {},
                onThrown: (error) => {
                  thrown.error = error;
                },
                invoke: this.#invoker(
                  turn,
                  stepIndex,
                  tools,
                  messages,
                  toolCallId,
                  scope
                )
              }
            );
            if (outcome.ok)
              outcome = { ok: true, output: asJson(outcome.output) };
          }
          await this.#extensions.hook("afterToolCall", {
            session,
            operationId,
            toolCallId,
            toolName,
            input: runInput,
            attempt,
            ...around,
            ...outcome,
            ...thrown
          });
          // Kept here, in the same turn of the event loop as the check
          // below, so a park's snapshot has it or its edit follows the park.
          const kept = keptOutcome(outcome, scope, tool, toolCallId, key);
          scope.settled.set(toolCallId, kept);
          // Settled after its sibling parked: what that park kept gets it,
          // here, since the run that started it has ended. A later park of
          // the same call replaced it, and keeps its own outcome.
          const at = scope.kept;
          if (at) {
            await this.#parkedEdit(at.session, at.messageId, async () => {
              const stored = await this.#parkedCalls(at.session, at.messageId);
              const call = stored[at.toolCallId];
              // Its own park, or a later one that answered it as
              // interrupted for now: the same invocation, so this is its
              // outcome. Any other later park reran it, and keeps its own.
              const provisional = call?.provisional?.includes(toolCallId);
              if (
                !call ||
                (call.generation !== at.generation && !provisional)
              ) {
                return;
              }
              stored[at.toolCallId] = {
                ...call,
                calls: kept
                  ? { ...call.calls, [toolCallId]: kept }
                  : call.calls,
                inflight: (call.inflight ?? []).filter(
                  (id) => id !== toolCallId
                ),
                ...(call.provisional && {
                  provisional: call.provisional.filter(
                    (id) => id !== toolCallId
                  )
                })
              };
              await this.#storeParked(at.session, at.messageId, stored);
            });
          }
          // The step keeps which call it ran, so a replay that reaches this
          // position with another call doesn't take its result.
          return { ...outcome, call: key };
        }) as unknown as (attempt: TaskStepAttempt) => Promise<TaskJson>
      );
      scope.running.set(toolCallId, step);
      try {
        const recorded = ((await step) ?? {
          // Its result did not reach the journal whole before a reset.
          ok: false,
          errorText: INTERRUPTED_TOOL_ERROR,
          call: key
        }) as unknown as KeptOutcome;
        if (recorded.call !== undefined && recorded.call !== key) {
          // The step's call ran: what it did is kept for its position, so
          // a park after this carries it, and it never runs again.
          scope.made[toolCallId] = recorded;
          return { ok: false, errorText: DIVERGED_CALL_ERROR };
        }
        const outcome = givenOutcome(recorded);
        // A call the park cut short: a tool safe to rerun runs again after
        // the approval; any other is reported interrupted, since what it did
        // is unknown.
        const kept = keptOutcome(outcome, scope, tool, toolCallId, key);
        if (kept) scope.made[toolCallId] = kept;
        return outcome;
      } finally {
        scope.running.delete(toolCallId);
      }
    };
  }

  /** Keep what a parked tool called, for the run after its approval. */
  async #park(
    session: ThinkSessionId,
    messageId: string,
    toolCallId: string,
    call: ParkedCall
  ): Promise<void> {
    await this.#parkedEdit(session, messageId, async () => {
      const stored = await this.#parkedCalls(session, messageId);
      stored[toolCallId] = call;
      await this.#storeParked(session, messageId, stored);
    });
  }

  /** One message's parked-call edits, one after another, by message. */
  readonly #parkedEdits = new Map<string, Promise<void>>();

  /**
   * Run `edit` after the message's earlier parked-call edits: tools of one
   * step park at once, and each read-modify-write must see the last.
   */
  async #parkedEdit(
    session: ThinkSessionId,
    messageId: string,
    edit: () => Promise<void>
  ): Promise<void> {
    const key = JSON.stringify([session, messageId]);
    const before = this.#parkedEdits.get(key) ?? Promise.resolve();
    const done = before.then(edit, edit);
    const settled = done.catch(() => {});
    this.#parkedEdits.set(key, settled);
    try {
      await done;
    } finally {
      // The last edit in line clears the entry, so the map stays bounded.
      if (this.#parkedEdits.get(key) === settled) {
        this.#parkedEdits.delete(key);
      }
    }
  }

  /** Forget what a parked tool kept, once its approval is used. */
  async #unpark(
    session: ThinkSessionId,
    messageId: string,
    toolCallId: string
  ): Promise<void> {
    await this.#parkedEdit(session, messageId, async () => {
      const stored = await this.#parkedCalls(session, messageId);
      if (!Object.hasOwn(stored, toolCallId)) return;
      delete stored[toolCallId];
      await this.#storeParked(
        session,
        messageId,
        Object.keys(stored).length === 0 ? undefined : stored
      );
    });
  }

  /** What a tool parked for an approval kept, by its call id, if any. */
  async #parkedCalls(
    session: ThinkSessionId,
    messageId: string
  ): Promise<Record<string, ParkedCall>> {
    const stored = await this.#parkedJson(this.#handle(session), messageId);
    if (!stored) return {};
    try {
      return JSON.parse(stored) as Record<string, ParkedCall>;
    } catch {
      // Pieces of two writes (a reset part way through one): nothing was
      // kept whole, as when a piece is missing.
      return {};
    }
  }

  /**
   * What a message's parked tools kept, as stored: one annotation, or, when
   * it is longer than one holds (a script that got large results before it
   * parked), a count there and the text in further annotations.
   */
  async #parkedJson(
    handle: Session,
    messageId: string
  ): Promise<string | undefined> {
    const first = (
      await handle.internal_annotations(PARKED_KIND, [messageId])
    ).get(messageId);
    const pieces = parkedPieces(first);
    if (first === undefined || pieces === 0) return first;
    let json = "";
    for (let piece = 1; piece <= pieces; piece++) {
      const part = (
        await handle.internal_annotations(parkedPieceKind(piece), [messageId])
      ).get(messageId);
      // A piece missing: nothing was kept whole.
      if (part === undefined) return undefined;
      json += part;
    }
    return json;
  }

  /** Store, or with `undefined` forget, what a message's parked tools kept. */
  async #storeParked(
    session: ThinkSessionId,
    messageId: string,
    stored: Record<string, ParkedCall> | undefined,
    handle: Session = this.#handle(session)
  ): Promise<void> {
    const before = parkedPieces(
      (await handle.internal_annotations(PARKED_KIND, [messageId])).get(
        messageId
      )
    );
    const json = stored === undefined ? undefined : JSON.stringify(stored);
    // Never between the two halves of one character: a stored text cannot
    // hold half of one.
    const parts =
      json === undefined || json.length <= ROW_PIECE_UNITS
        ? []
        : splitPieces(json, ROW_PIECE_UNITS);
    const pieces = parts.length;
    // The pieces first, then the annotation that says how many there are.
    for (const [at, part] of parts.entries()) {
      await handle.internal_setAnnotation(
        parkedPieceKind(at + 1),
        messageId,
        part
      );
    }
    if (json === undefined) {
      await handle.internal_deleteAnnotation(PARKED_KIND, messageId);
    } else {
      await handle.internal_setAnnotation(
        PARKED_KIND,
        messageId,
        pieces === 0 ? json : `${PARKED_PIECES_MARK}${pieces}`
      );
    }
    for (let piece = pieces + 1; piece <= before; piece++) {
      await handle.internal_deleteAnnotation(parkedPieceKind(piece), messageId);
    }
  }

  /**
   * The approval request for a call whose input just arrived in the model's
   * stream, when the call needs approval: decided as at the call's turn to
   * run (the host's `toolApproval`, then the tool's own `needsApproval`),
   * once, and remembered for it.
   */
  async #approvalRequest(
    call: ChatModelCall,
    turn: TurnContext,
    replyId: string,
    chunk: Extract<UIMessageChunk, { type: "tool-input-available" }>,
    reply?: UIMessage
  ): Promise<UIMessageChunk | undefined> {
    const { session, built, live } = turn;
    const { tools } = built;
    // SAFETY: the call as its tool part will hold it.
    const part = {
      type: chunk.dynamic ? "dynamic-tool" : `tool-${chunk.toolName}`,
      ...(chunk.dynamic && { toolName: chunk.toolName }),
      toolCallId: chunk.toolCallId,
      state: "input-available",
      input: chunk.input,
      ...(chunk.providerMetadata !== undefined && {
        callProviderMetadata: chunk.providerMetadata
      })
    } as unknown as ToolCallPart;
    const tool = offeredTo(toolOf(tools, built.overrides, part));
    if (!tool) return undefined;
    // The transcript is converted only for a tool whose own rule reads it.
    const byTool = async (): Promise<boolean> => {
      if (typeof tool.needsApproval !== "function") {
        return tool.needsApproval === true;
      }
      return toolNeedsApproval(tool, chunk.input, {
        toolCallId: chunk.toolCallId,
        // The reply as it stood before this model call: this call's own
        // chunks are not in it yet.
        messages: await toolMessages(call, built, replyId, reply)
      });
    };
    const needsApproval = Boolean(
      (await this.#options.toolApproval?.({
        session,
        toolName: chunk.toolName,
        toolCallId: chunk.toolCallId,
        input: chunk.input
      })) || (await byTool())
    );
    (live.approvals ??= new Map()).set(chunk.toolCallId, needsApproval);
    if (!needsApproval) return undefined;
    // Traced as a wrapped call asks: the tool's span, with the approval it
    // waits on under it.
    this.#traceOf(turn).approval(chunk.toolName, chunk.toolCallId, "requested");
    return {
      type: "tool-approval-request",
      approvalId: `approval:${chunk.toolCallId}`,
      toolCallId: chunk.toolCallId,
      ...this.#describedApproval(chunk.toolCallId).sent
    } as UIMessageChunk;
  }

  /**
   * Run a model step's server tool calls, each as a durable step of the
   * turn's run, and stream their results. A call that needs approval is
   * asked for instead. Returns the reply with the results in it.
   */
  async *#runTools(
    call: ChatModelCall,
    turn: TurnContext,
    message: UIMessage,
    calls: readonly ToolCallPart[],
    signal: AbortSignal
  ): AsyncGenerator<UIMessageChunk, UIMessage> {
    const { session, operationId, built } = turn;
    const { tools } = built;
    // The reply's last step holds these calls: the model was sent the
    // steps before it.
    const modelMessages = await toolMessages(
      call,
      built,
      message.id,
      beforeLastStep(message)
    );
    // Named by the reply's model step, which every attempt rebuilds the
    // same: a provider may reuse a tool-call id in a later step.
    const stepIndex = message.parts.filter(
      (part) => part.type === "step-start"
    ).length;
    let current = message;

    const toRun: ToolCallPart[] = [];
    for (const part of calls) {
      const toolName = toolNameOf(part);
      const tool = offeredTo(toolOf(tools, built.overrides, part));
      if (tool && part.state === "input-available") {
        const needsApproval =
          turn.live.approvals?.get(part.toolCallId) ??
          ((await this.#options.toolApproval?.({
            session,
            toolName,
            toolCallId: part.toolCallId,
            input: part.input
          })) ||
            (await toolNeedsApproval(tool, part.input, {
              toolCallId: part.toolCallId,
              messages: modelMessages
            })));
        if (needsApproval) {
          // Traced when it was decided as the call streamed in
          // (`#approvalRequest`); here only when it was not.
          if (turn.live.approvals?.get(part.toolCallId) === undefined) {
            this.#traceOf(turn).approval(
              toolName,
              part.toolCallId,
              "requested"
            );
          }
          const approvalId = `approval:${part.toolCallId}`;
          const described = this.#describedApproval(part.toolCallId);
          current = withToolPart(
            current,
            part.toolCallId,
            (toolPart) =>
              // SAFETY: the new state is set with exactly the fields it
              // requires.
              ({
                ...toolPart,
                state: "approval-requested",
                approval: { id: approvalId, ...described.stored }
              }) as ToolCallPart
          );
          yield {
            type: "tool-approval-request",
            approvalId,
            toolCallId: part.toolCallId,
            ...described.sent
          } as UIMessageChunk;
          continue;
        }
      }
      toRun.push(part);
    }

    const aborted = new Promise<"aborted">((resolveAbort) => {
      if (signal.aborted) resolveAbort("aborted");
      else {
        signal.addEventListener("abort", () => resolveAbort("aborted"), {
          once: true
        });
      }
    });
    const maxAttempts =
      this.#options.recovery?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    // Each call's result is streamed as it finishes, so a reset after one
    // of several leaves the finished ones in the reply.
    const finished: { toolCallId: string; outcome: ToolOutcome }[] = [];
    // What the tool hooks are told of a call beside its input, and what a
    // tool's `execute` threw in this isolate (its outcome keeps the text).
    const around = {
      step: turn.live.hookStep ?? 0,
      messages: modelMessages,
      signal: stopAsToolsSeeIt(signal)
    };
    const thrown = new Map<string, unknown>();
    /** Preliminary outputs the running tools reported, not yet streamed. */
    const interim: UIMessageChunk[] = [];
    // Calls that parked for an approval inside them.
    const parkedCalls: {
      toolCallId: string;
      asked: string;
      approvalId: string;
    }[] = [];
    let wake = () => {};
    let left = toRun.length;
    const all = Promise.all(
      toRun.map(async (part) => {
        (turn.live.started ??= new Set()).add(part.toolCallId);
        const toolName = toolNameOf(part);
        const tool = offeredTo(toolOf(tools, built.overrides, part));
        const { toolCallId } = part;
        // Parked for an approval inside it: what it called before is
        // answered from what it kept, and the approved call runs.
        // Read in line with the edits, so a sibling that settled late is in.
        let kept: ParkedCall | undefined;
        if (part.state === "approval-responded" && part.approval.approved) {
          await this.#parkedEdit(session, current.id, async () => {
            kept = (await this.#parkedCalls(session, current.id))[toolCallId];
          });
        }
        try {
          // SAFETY: the step returns what the function below returns.
          const recorded = ((await journalled(
            turn.run,
            `tool:${stepIndex}:${toolCallId}`,
            async ({ attempt }) => {
              let input: unknown = part.input;
              // Removed since the model was offered it, or never offered.
              if (!tool) {
                return {
                  ...keptInput(input, part.input),
                  attempt,
                  outcome: {
                    ok: false,
                    // A lent tool's executor went with its caller's turn.
                    errorText:
                      executorOf(part) === "lent"
                        ? INTERRUPTED_TOOL_ERROR
                        : `Tool "${toolName}" is no longer available.`
                  }
                } as TaskJson;
              }
              // Started before with no result recorded: a reset cut it off.
              if (
                attempt > 1 &&
                (toolRecovery(tool) === "report" ||
                  this.#cutOffWithoutProgress(turn.run, toolCallId, attempt) >=
                    maxAttempts)
              ) {
                return {
                  ...keptInput(input, part.input),
                  attempt,
                  outcome: { ok: false, errorText: INTERRUPTED_TOOL_ERROR }
                } as TaskJson;
              }
              const decision = await this.#extensions.hook("beforeToolCall", {
                session,
                operationId,
                toolCallId,
                toolName,
                input,
                attempt,
                ...around
              });
              // A hook that answers for a call a person approved: the
              // tool does not run, and its approval is still traced.
              if (
                (decision?.action === "block" ||
                  decision?.action === "substitute") &&
                part.state === "approval-responded" &&
                part.approval.approved
              ) {
                this.#traceOf(turn).approval(toolName, toolCallId, "approved");
              }
              if (decision?.action === "block") {
                return {
                  ...keptInput(input, part.input),
                  attempt,
                  outcome: { ok: false, errorText: decision.reason }
                } as TaskJson;
              }
              if (decision?.action === "substitute") {
                return {
                  ...keptInput(input, part.input),
                  attempt,
                  outcome: { ok: true, output: asJson(decision.output) }
                } as TaskJson;
              }
              if (decision?.action === "run" && decision.input !== undefined) {
                input = decision.input;
              }
              let markParked = () => {};
              const parked = new Promise<undefined>((resolve) => {
                markParked = () => resolve(undefined);
              });
              const parking = new AbortController();
              const scope: InvokeScope = {
                signal,
                seed: kept?.calls ?? {},
                ...(kept?.inflight &&
                  kept.inflight.length > 0 && {
                    unknown: new Set(kept.inflight)
                  }),
                ...(kept && { approved: kept.pending }),
                made: {},
                parking,
                park: markParked,
                running: new Map(),
                settled: new Map(),
                provisional: new Set(kept?.provisional)
              };
              // The turn's stop, or the park when a call inside it waits
              // for approval.
              const toolSignal = AbortSignal.any([
                stopAsToolsSeeIt(signal),
                parking.signal
              ]);
              const running = executeTool(
                this.#tracedTool(
                  toolName,
                  tool,
                  this.#traceOf(turn),
                  // Its own approval, not one for a call it made (that
                  // call's span says so, when the rerun reaches it).
                  part.state === "approval-responded" &&
                    part.approval.approved &&
                    kept === undefined
                    ? toolCallId
                    : undefined
                ),
                input,
                {
                  toolCallId,
                  messages: modelMessages,
                  abortSignal: toolSignal,
                  onThrown: (error) => {
                    thrown.set(toolCallId, error);
                    if (error instanceof Error) {
                      (turn.live.thrown ??= new Map()).set(
                        thrownKey(message.id, stepIndex, toolCallId),
                        error.toString()
                      );
                    }
                  },
                  invoke: this.#invoker(
                    turn,
                    stepIndex,
                    tools,
                    modelMessages,
                    toolCallId,
                    scope
                  ),
                  onPreliminary: (output) => {
                    // A tool that ignores its abort reports nothing after it.
                    if (toolSignal.aborted) return;
                    const chunk: UIMessageChunk = {
                      type: "tool-output-available",
                      toolCallId,
                      output,
                      preliminary: true
                    };
                    // Into the reply's stream, like the call's result: the
                    // turn's tabs and its `chunk` events get it from there.
                    interim.push(chunk);
                    wake();
                  }
                }
              );
              // A tool that parks is aborted; what it returns is dropped.
              running.catch(() => {});
              const outcome = await Promise.race([running, parked]);
              if (!outcome || scope.parked) {
                const pending = scope.parked;
                if (!pending) throw new Error("A tool parked without a call");
                // The approval is asked at once. Calls its siblings still
                // run are kept as running; each adds its outcome when it
                // settles (the park aborted them).
                // The snapshot and `scope.kept` are taken together: a call
                // that settles after this adds itself behind the park.
                const calls: Record<string, ToolOutcome> = {
                  ...scope.seed,
                  ...scope.made
                };
                for (const [id, settled] of scope.settled) {
                  if (settled) calls[id] = settled;
                }
                // A call the parked one was made under is no sibling: it
                // runs again on the approved path.
                const inflight = [...scope.running.keys()].filter(
                  (id) =>
                    !scope.settled.has(id) &&
                    !isAncestorOf(id, pending.toolCallId)
                );
                const generation = crypto.randomUUID();
                scope.kept = {
                  session,
                  messageId: current.id,
                  toolCallId,
                  generation
                };
                await this.#park(session, current.id, toolCallId, {
                  calls,
                  pending,
                  generation,
                  ...(inflight.length > 0 && { inflight }),
                  ...(scope.provisional.size > 0 && {
                    provisional: [...scope.provisional]
                  })
                });
                // The approval names the exact call it asks for, so an
                // answer to an earlier request (other input at the same
                // position) doesn't answer this one.
                return {
                  parked: pending.toolCallId,
                  approval: `approval:${pending.toolCallId}#${digestOf(pending.input)}`
                } as TaskJson;
              }
              // Run to the end: what it kept is no longer needed.
              if (kept) await this.#unpark(session, current.id, toolCallId);
              // Journaled as JSON: an output's own `toJSON` decides its form.
              return {
                ...keptInput(input, part.input),
                attempt,
                outcome: outcome.ok
                  ? { ok: true, output: asJson(outcome.output) }
                  : outcome
              } as TaskJson;
            }
          )) ?? {
            // Its result did not reach the journal whole before a reset.
            outcome: { ok: false, errorText: INTERRUPTED_TOOL_ERROR }
          }) as unknown as
            | { outcome: ToolOutcome; input?: unknown; attempt?: number }
            | { parked: string; approval?: string };
          if (signal.aborted) return;
          if ("parked" in recorded) {
            parkedCalls.push({
              toolCallId,
              // The call asked for approval: this one, or one it made.
              asked: recorded.parked,
              approvalId: recorded.approval ?? `approval:${recorded.parked}`
            });
            return;
          }
          await this.#extensions.hook("afterToolCall", {
            session,
            operationId,
            toolCallId,
            toolName,
            // The step kept the input only when a hook changed it.
            input: "input" in recorded ? recorded.input : part.input,
            attempt: recorded.attempt ?? 1,
            ...around,
            ...recorded.outcome,
            ...(thrown.has(toolCallId) && { error: thrown.get(toolCallId) })
          });
          finished.push({ toolCallId, outcome: recorded.outcome });
        } finally {
          left -= 1;
          wake();
        }
      })
    );
    while (left > 0 || finished.length > 0 || interim.length > 0) {
      if (finished.length === 0 && interim.length === 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
          aborted,
          all
        ]);
      }
      // Aborted while they ran: the stop settles the calls.
      if (signal.aborted) return current;
      // What the tools reported so far, before any result that followed.
      for (const chunk of interim.splice(0)) yield chunk;
      for (const { toolCallId, outcome } of finished.splice(0)) {
        // What this call reported while an earlier chunk was being sent
        // goes before its result: sent after it, the progress would be
        // stored over the result.
        for (let at = 0; at < interim.length;) {
          const chunk = interim[at];
          if ("toolCallId" in chunk && chunk.toolCallId === toolCallId) {
            interim.splice(at, 1);
            yield chunk;
          } else {
            at += 1;
          }
        }
        current = withToolPart(current, toolCallId, (part) =>
          withOutcome(part, outcome)
        );
        // A sibling that fails the turn after this does not lose it.
        turn.live.reply = current;
        yield outcome.ok
          ? {
              type: "tool-output-available",
              toolCallId,
              output: outcome.output
            }
          : {
              type: "tool-output-error",
              toolCallId,
              errorText: outcome.errorText
            };
      }
    }
    // A step that ended the attempt (a reset, a suspension) ends it here.
    await all;
    if (signal.aborted) return current;
    for (const { toolCallId, asked, approvalId } of parkedCalls) {
      // The host describes the call that asked, which a tool's own call
      // names by its own id; the reply's part is the outer call's.
      const described = this.#describedApproval(asked);
      current = withToolPart(
        current,
        toolCallId,
        (part) =>
          // SAFETY: the new state is set with exactly the fields it requires.
          ({
            ...part,
            state: "approval-requested",
            approval: { id: approvalId, ...described.stored }
          }) as ToolCallPart
      );
      turn.live.reply = current;
      yield {
        type: "tool-approval-request",
        approvalId,
        toolCallId,
        ...described.sent
      } as UIMessageChunk;
    }
    return current;
  }

  // ── Settling ─────────────────────────────────────────────────────────────

  /**
   * Keep what an operation that cannot run on streamed: its reply as this
   * attempt holds it (`live`), or rebuilt from the turn's stream, with any
   * server tool call it left open failed with `reason`; the stream is
   * discarded in the same transaction. Returns the reply as it is left.
   */
  async #keepStreamed(
    run: TaskStep | undefined,
    session: ThinkSessionId,
    runId: string,
    reason: string,
    live?: LiveRun,
    /**
     * A stop, with the calls the stopped attempt started: an approved call
     * it never started stays approved (a tab's later result still lands and
     * continues, as on Think); only a reset reports a call as interrupted.
     */
    stopped?: { readonly started: ReadonlySet<string> }
  ): Promise<UIMessage | undefined> {
    const handle = this.#handle(session);
    const stored = async (id: string | null | undefined) => {
      const message = id == null ? null : await handle.getMessage(id);
      return message ? asUIMessage(message) : undefined;
    };
    // A run carried forward from a released version and not placed yet
    // has that version's stream and progress.
    const placed = this.#tasks.checkpointOf<Placed>(runId, PLACED_KEY);
    const legacy =
      live === undefined && placed === undefined
        ? this.#tasks.checkpointOf<TurnState>(runId, TURN_KEY)
        : undefined;
    // A new reply goes under the question it answers (a regenerated one is
    // a branch there); a continued one is already in place.
    const parentId = legacy
      ? (legacy.parentId ?? undefined)
      : placed && "continues" in placed && !placed.continues
        ? placed.questionId
        : undefined;
    const streamId = legacy
      ? (legacy.streamId ?? undefined)
      : chatTurnStreamId(runId);
    const streams = this.#streams.__DO_NOT_USE_WILL_BREAK__sync();
    const chunks =
      streamId === undefined
        ? []
        : (legacy
            ? this.#streamChunks(streamId)
            : this.#turnChunks(runId)
          ).filter((chunk) => chunk.type !== "error");
    const open =
      streamId !== undefined && streams.getStream(streamId) !== undefined;
    // The loop's own reply, without the reasoning the turn didn't send.
    let message =
      live?.reply && live.hideReasoning
        ? {
            ...live.reply,
            // Only this run's: reasoning stored before it stays.
            parts: live.reply.parts.filter(
              (part, at) =>
                part.type !== "reasoning" || at < (live.storedParts ?? 0)
            )
          }
        : live?.reply;
    if (!message && legacy) {
      const existing = await stored(legacy.messageId);
      message =
        chunks.length > 0
          ? accumulate(
              legacy.messageId ?? crypto.randomUUID(),
              existing,
              chunks
            )
          : undefined;
      if (message) message = settledPartial(message);
    } else if (!message && chunks.length > 0) {
      const start = chunks.find((chunk) => chunk.type === "start");
      const id =
        start?.type === "start" && start.messageId !== undefined
          ? start.messageId
          : undefined;
      // A reply the turn continues is its base, as it was when the turn
      // began (the turn definition's record of it).
      const base = this.#tasks.checkpointOf<{ id: string; parts: number }>(
        runId,
        CHAT_BASE_CHECKPOINT
      );
      const existing = base && (await stored(base.id));
      const rebuilt = accumulate(
        id ?? crypto.randomUUID(),
        existing && base
          ? { ...existing, parts: existing.parts.slice(0, base.parts) }
          : undefined,
        chunks
      );
      message = rebuilt && settledPartial(rebuilt);
    }
    // A finished tool's result too large for the turn's stream is in its
    // step: the rebuilt reply shows the call unanswered without it.
    if (message && !live) {
      const split = this.#tasks.checkpointOf<Record<string, true>>(
        runId,
        PIECES_KEY
      );
      for (const name of Object.keys(split ?? {})) {
        const toolCallId = name.slice(name.indexOf(":", 5) + 1);
        // Only a call the rebuilt reply shows unanswered, or answered by
        // what the tool reported while it ran: its pieces are not read
        // for a call that has its result.
        const unanswered = (part: ToolCallPart) =>
          part.state === "input-available" ||
          part.state === "approval-responded" ||
          (part.state === "output-available" && part.preliminary === true);
        if (
          !message.parts.some(
            (part) =>
              isToolCallPart(part) &&
              part.toolCallId === toolCallId &&
              unanswered(part)
          )
        ) {
          continue;
        }
        const outcome = this.#journalledOutcome(runId, name);
        if (!outcome) continue;
        message = withToolPart(message, toolCallId, (part) =>
          unanswered(part)
            ? withOutcome(
                // The progress is not part of the result.
                { ...part, preliminary: undefined } as ToolCallPart,
                outcome
              )
            : part
        );
      }
    }
    const drop = () => {
      if (streamId !== undefined && streams.getStream(streamId)) {
        streams.deleteUnchecked(streamId);
      }
    };
    // As the chat host stores a reply: the host's policy for what is kept.
    const unrun = new Set(live?.unrun);
    if (stopped && message) {
      for (const part of lastStep(message)) {
        if (
          isToolCallPart(part) &&
          part.state === "approval-responded" &&
          !stopped.started.has(part.toolCallId)
        ) {
          unrun.add(part.toolCallId);
        }
      }
    }
    const settled = message && settleOpenCalls(message, reason, unrun);
    const storedReply = this.#options.hooks?.storedReply;
    const keep = settled && storedReply ? storedReply(settled) : settled;
    if (!keep || !hasContent(keep)) {
      drop();
      return undefined;
    }
    await this.#commit(run, session, open ? streamId : undefined, (put) =>
      put(keep, parentId !== undefined ? { parentId } : {})
    );
    // A stream the turn errored is not settled again by the commit.
    drop();
    this.#events.emit(session, { type: "message", message: keep });
    return keep;
  }

  /**
   * An operation's run changed status. When it ended, finish it if its
   * handler did not (an abort, the memory-limit breaker), then tell
   * everyone. Tasks calls this at least once per end, and `wait()`
   * resolves after it returned.
   */
  async #onStatus(record: TaskRecord): Promise<void> {
    await this.#reportStatus(record);
    if (record.definition !== SUBMISSION_DEFINITION) return;
    try {
      await this.#options.onSubmissionStatus?.(
        await this.#withText(this.#inspection(record))
      );
    } catch (error) {
      console.error("ThinkHarness onSubmissionStatus failed", error);
    }
  }

  /** An operation's status report: its event, and a settled one's end. */
  async #reportStatus(record: TaskRecord): Promise<void> {
    const [session, operationId] = this.#operationOf(record.runId);
    if (isQueued(record)) {
      this.#events.emit(session, {
        type: "operation",
        status: { operationId, status: "queued" }
      });
      return;
    }
    if (!TERMINAL.includes(record.status)) return;
    const atEnd = this.#repliesAtEnd.get(record.runId);
    this.#repliesAtEnd.delete(record.runId);
    this.#cutoffs.delete(record.runId);
    // A cut call whose next attempt never came (the turn ended instead).
    this.#cut.delete(operationId);
    this.#failedWith.delete(record.runId);
    let result = this.#result(record);
    let message: UIMessage | undefined;
    if (record.status === "completed") {
      const outcome = record.result as OperationOutcome | undefined;
      // At hand when the run settled in this isolate; read otherwise.
      message =
        outcome?.messageId === undefined
          ? undefined
          : atEnd?.id === outcome.messageId
            ? atEnd
            : await this.#storedReply(session, outcome.messageId);
      // A reply's text too long for the run's result is the message's.
      if (result.status === "done" && result.text === undefined && message) {
        result = { ...result, text: textOf(message) };
      }
    } else {
      // A stopped attempt still unwinding in this isolate keeps what it
      // streamed itself; anything it left is kept from the turn's stream.
      const live = this.#live.get(session);
      if (record.status === "aborted" && live?.operationId === operationId) {
        await live.done;
      }
      message = await this.#keepStreamed(
        undefined,
        session,
        record.runId,
        result.status === "unanswered"
          ? (result.reason ?? "unanswered")
          : "unanswered",
        undefined,
        record.status === "aborted" && live?.operationId === operationId
          ? { started: live.started ?? new Set() }
          : undefined
      );
      // A cancelled run has no result to carry the reply it left: its
      // inspection reads it from here.
      if (message && record.status === "aborted") {
        try {
          this.#tasks.patchMetadata(record.runId, KEPT_REPLY_KEY, {
            messageId: message.id
          });
        } catch (error) {
          console.warn("ThinkHarness could not record a kept reply", error);
        }
      }
    }
    // A turn that brought a body of its own puts the chat's request context
    // back when an attempt ends. One that ended with no attempt to do it (a
    // reset, then a stop before it ran again) has it put back here, from
    // what the run kept. Only a run that did not end done is read.
    if (result.status !== "done") {
      const kept = this.#tasks.checkpointOf<{ context: string | null }>(
        record.runId,
        PINNED_CONTEXT_KEY
      );
      if (kept) {
        await this.#handle(session).internal_setConfig(
          CHAT_REQUEST_CONTEXT_KEY,
          kept.context
        );
      }
    }
    this.#events.emit(session, {
      type: "operation",
      status:
        result.status === "done"
          ? {
              operationId,
              status: "done",
              ...(result.text !== undefined && { text: result.text })
            }
          : {
              operationId,
              status: "unanswered",
              ...(result.reason !== undefined && { reason: result.reason })
            }
    });
    // A `chat()` caller still taking its chunks hears them, and that the
    // reply is done, before the host's turn-end hook runs, as on Think.
    // Only a reply that is done: a stop may come from inside one of those
    // callbacks, which then waits for this run to end.
    if (result.status === "done") {
      await this.#chatDeliveries.get(runIdOf(session, operationId))?.();
    }
    try {
      // The tab the operation ran for, from the record this report holds.
      const origin = chatOriginIn(record.metadata);
      await this.#extensions.hook("onTurnEnd", {
        ...result,
        ...((record.result as OperationOutcome | undefined)?.continuation && {
          continuation: true
        }),
        ...(message && { message }),
        ...(origin && { origin })
      });
    } catch (error) {
      console.error("ThinkHarness onTurnEnd hook failed", error);
    }
  }

  /** A settled operation's result, from its run. */
  /**
   * @internal The structured output a settled operation's last model call
   * parsed (its `beforeTurn` asked with `output`), or undefined.
   */
  operationOutput(session: ThinkSessionId, operationId: string): unknown {
    // As in Think, this isolate's caller gets the value the schema
    // produced; across a restart, the JSON the run's result kept.
    const runId = this.#runIdFor(session, operationId);
    if (this.#outputValues.has(runId)) {
      const value = this.#outputValues.get(runId);
      this.#outputValues.delete(runId);
      return value;
    }
    const record = this.#tasks.peek(runId);
    if (record?.status !== "completed") return undefined;
    // SAFETY: the handler's result is an OperationOutcome.
    const outcome = record.result as OperationOutcome;
    return outcome.status === "done" ? outcome.output : undefined;
  }

  /**
   * Structured outputs as their schemas produced them, by run, until read:
   * at most `MAX_OUTPUT_VALUES`, oldest dropped first (a dropped one is
   * read as the run's stored JSON).
   */
  readonly #outputValues = new Map<string, unknown>();

  /**
   * The reply each run ended with, from its settle to its status report,
   * so the report does not read it back. In memory: a report in another
   * isolate reads it.
   */
  readonly #repliesAtEnd = new Map<string, UIMessage>();

  async #storedReply(
    session: ThinkSessionId,
    messageId: string
  ): Promise<UIMessage | undefined> {
    const stored = await this.#handle(session).getMessage(messageId);
    return stored ? asUIMessage(stored) : undefined;
  }

  /**
   * What a tool's step journalled in pieces, read from outside its run (a
   * stop with no attempt running). `undefined` when a piece is missing.
   */
  #journalledOutcome(runId: string, name: string): ToolOutcome | undefined {
    const recorded = this.#tasks.stepResultOf(runId, name);
    const pieces =
      typeof recorded === "object" && recorded !== null
        ? (recorded as Record<string, unknown>)[PIECES_KEY]
        : undefined;
    if (typeof pieces !== "number") return undefined;
    let json = "";
    for (let piece = 0; piece < pieces; piece++) {
      const part = this.#tasks.stepResultOf(runId, `${name}:piece:${piece}`);
      if (typeof part !== "string") return undefined;
      json += part;
    }
    return (JSON.parse(json) as { outcome?: ToolOutcome }).outcome;
  }

  /**
   * A result with its text: one whose reply was too long for the run's
   * result has it read from the reply's message.
   */
  async #withText<T extends ThinkOperationStatus>(status: T): Promise<T> {
    if (
      status.status !== "done" ||
      status.text !== undefined ||
      status.messageId === undefined
    ) {
      return status;
    }
    const stored = await this.#handle(status.session).getMessage(
      status.messageId
    );
    return { ...status, text: stored ? textOf(asUIMessage(stored)) : "" };
  }

  #result(record: TaskRecord): ThinkOperationResult {
    const [session, operationId] = this.#operationOf(record.runId);
    const unanswered = (reason: string | undefined): ThinkOperationResult => ({
      operationId,
      session,
      status: "unanswered",
      ...(reason !== undefined && { reason })
    });
    switch (record.status) {
      case "completed": {
        // SAFETY: the handler's result is an OperationOutcome.
        const outcome = record.result as OperationOutcome;
        return outcome.status === "done"
          ? {
              operationId,
              session,
              status: "done",
              text: outcome.text,
              ...(outcome.messageId !== undefined && {
                messageId: outcome.messageId
              })
            }
          : {
              ...unanswered(outcome.reason),
              ...(outcome.gaveUpWith !== undefined && {
                gaveUpWith: outcome.gaveUpWith
              }),
              // The partial it kept, as the type says: what it wrote.
              ...(outcome.messageId !== undefined && {
                messageId: outcome.messageId
              })
            };
      }
      case "error":
        return unanswered(
          record.error?.name === "TaskMemoryLimitSealed"
            ? "out_of_memory"
            : record.error?.message
        );
      default:
        // Whether the operation was withdrawn or aborted is whether its
        // run had started, whatever reason its caller gave.
        return unanswered(
          record.status === "aborted"
            ? abortedAs(record)
            : (record.reason ?? "aborted")
        );
    }
  }

  // ── Storage ──────────────────────────────────────────────────────────────

  /**
   * Every open operation, oldest first, in one session's lane or in all.
   * Open operations are what callers submitted and have not settled, so
   * the list has no cap of its own.
   */
  #open(session?: ThinkSessionId): TaskRecord[] {
    const [operations, submissions] = DEFINITIONS.map((definition) =>
      this.#tasks.peekList({
        definition,
        ...(session !== undefined && { lane: laneOf(session) }),
        status: ["pending", "running"],
        results: false,
        order: "oldest",
        limit: Number.MAX_SAFE_INTEGER
      })
    );
    if (submissions.length === 0) return operations;
    if (operations.length === 0) return submissions;
    // Both lists are oldest first: merge them by acceptance time.
    const merged: TaskRecord[] = [];
    let i = 0;
    let j = 0;
    while (i < operations.length || j < submissions.length) {
      const next =
        j >= submissions.length ||
        (i < operations.length &&
          operations[i].createdAt <= submissions[j].createdAt)
          ? operations[i++]
          : submissions[j++];
      merged.push(next);
    }
    return merged;
  }

  /** The Sessions handle for a session, configured on first use. */
  /**
   * Give the Sessions the harness owns this capability's Lifecycle
   * services. Done on first use, not only in `onStart`, because an
   * RPC can read a transcript before startup (the read itself then waits
   * for startup).
   */
  #bindOwned(): void {
    if (this.#bound) return;
    // The harness's services, but Sessions' own schema handle: its version
    // is Sessions' (`sessions`), not the harness's carry-forward step.
    // A Proxy, not a spread: a spread calls every getter now, and `name`
    // throws on an object addressed without a name until startup has loaded
    // the stored one. Everything but `schema` is read when used.
    const services = this.lifecycle;
    const schema = capabilitySchema(services, this.#sessions.capabilityId);
    bindLifecycleCapability(
      this.#sessions,
      // An empty target: the services are frozen, and a Proxy of a frozen
      // object must return its own `schema`.
      new Proxy({} as typeof services, {
        get: (_target, key) =>
          key === "schema" ? schema : Reflect.get(services, key)
      })
    );
    this.#bound = true;
    // Writes made on a session's Sessions handle (from `configureSession`)
    // go around the harness; pass them on as events, so listeners and chat
    // clients see them too. The harness's own writes already emitted theirs.
    this.#sessions.subscribe((change) => {
      const session = change.sessionId;
      // The reply a running turn holds to read at its end (`LiveRun.stored`)
      // follows every write of that message: a later write replaces it, and
      // a write that removes it, or one this cannot follow, drops it.
      const held = this.#live.get(session);
      if (held?.stored) {
        if (
          change.type === "append" ||
          change.type === "update" ||
          change.type === "import"
        ) {
          if (change.message.id === held.stored.id) {
            held.stored = asUIMessage(change.message);
          }
        } else {
          held.stored = undefined;
        }
      }
      switch (change.type) {
        case "append":
        case "update":
        case "import":
          if (this.#takeOwn(session, change.message.id)) return;
          // A message changed outside a turn: what earlier requests sent.
          if (change.type === "update") this.#rewrote(session, "edit");
          // The running turn's own question or reply: the chat turn stores
          // them through the session, and its own lists carry them to the
          // tabs, once.
          // Only in a session a host serves through the shared chat
          // dispatch: with none, a listener (a channel) hears of the reply
          // from this event alone, and a host may ask that its session's
          // listeners still do (`chatDeps`).
          if (
            !this.#heardSessions.has(session) &&
            this.framedByTurn(session, change.message.id)
          ) {
            return;
          }
          this.#events.emit(session, {
            type: "message",
            message: asUIMessage(change.message)
          });
          return;
        case "clear":
          if ((this.#ownClears.get(session) ?? 0) > 0) return;
          this.#events.emit(session, { type: "reset" });
          return;
        case "compact":
        case "compaction":
          // Any compaction, the harness's own or Sessions' automatic one:
          // the prefix is gone and the summary hides the turns that wrote
          // the blocks, so the next turn rebuilds the context from them.
          // (Built here if this object has not used it yet.)
          void this.#context(session)
            ?.refreshSystemPrompt()
            .catch((error: unknown) =>
              console.warn("ThinkHarness could not refresh the context", error)
            );
          this.#rewrote(session, "compaction");
          this.#events.emit(session, { type: "transcript" });
          return;
        case "delete":
          this.#rewrote(session, "delete");
          // No one message describes these: the active path changed.
          this.#events.emit(session, { type: "transcript" });
          return;
      }
    });
  }

  #rewrote(
    session: ThinkSessionId,
    operation: "compaction" | "edit" | "delete"
  ): void {
    let rewrites = this.#rewrites.get(session);
    if (!rewrites) {
      rewrites = new Set();
      this.#rewrites.set(session, rewrites);
    }
    rewrites.add(operation);
  }

  /** Note messages the harness is about to write; returns the release. */
  #markOwn(session: ThinkSessionId, ids: readonly string[]): () => void {
    let own = this.#ownMessages.get(session);
    if (!own) {
      own = new Map();
      this.#ownMessages.set(session, own);
    }
    for (const id of ids) own.set(id, (own.get(id) ?? 0) + 1);
    return () => {
      const current = this.#ownMessages.get(session);
      if (!current) return;
      for (const id of ids) {
        const left = (current.get(id) ?? 1) - 1;
        if (left <= 0) current.delete(id);
        else current.set(id, left);
      }
      if (current.size === 0) this.#ownMessages.delete(session);
    };
  }

  /** Whether a change is one of the harness's own writes; consumes the mark. */
  #takeOwn(session: ThinkSessionId, id: string): boolean {
    const own = this.#ownMessages.get(session);
    const count = own?.get(id);
    if (!own || count === undefined) return false;
    if (count <= 1) own.delete(id);
    else own.set(id, count - 1);
    if (own.size === 0) this.#ownMessages.delete(session);
    return true;
  }

  /** @internal The answers to a message: its children in the tree. */
  async branches(
    session: ThinkSessionId,
    messageId: string
  ): Promise<UIMessage[]> {
    return asUIMessages(await this.#handle(session).getBranches(messageId));
  }

  /** @internal Full-text search over a session's messages. */
  search(
    session: ThinkSessionId,
    query: string,
    options?: { readonly limit?: number }
  ): Promise<SearchResult[]> {
    return this.#handle(session).search(
      query,
      options?.limit === undefined ? undefined : { limit: options.limit }
    );
  }

  /** @internal Compact a session with its compaction function. */
  async compact(session: ThinkSessionId): Promise<CompactResult | null> {
    // The change feed reports the compaction as a transcript event.
    return this.#handle(session).compact();
  }

  /** A session's context, from the `context` option. */
  #context(session: ThinkSessionId): Context | undefined {
    if (!this.#contexts.has(session)) {
      this.#contexts.set(
        session,
        this.#options.context?.(this.#handle(session), session)
      );
    }
    return this.#contexts.get(session);
  }

  #handle(session: ThinkSessionId): Session {
    this.#bindOwned();
    const handle = this.#sessions.session(session);
    if (!this.#configured.has(session)) {
      this.#configured.add(session);
      this.#options.configureSession?.(handle, session);
    }
    return handle;
  }

  /**
   * The extensions' remind sections as remind blocks of the session's
   * context: added the first time a label is built, and reading the
   * latest build's text, so a change reaches the model once as a reminder.
   */
  async #remindBlocks(
    context: Context,
    sections: readonly RemindSection[]
  ): Promise<void> {
    let texts = this.#remindTexts.get(context);
    if (!texts) {
      if (sections.length === 0) return;
      texts = new Map();
      this.#remindTexts.set(context, texts);
    }
    const current = texts;
    const built = new Set(sections.map(({ label }) => label));
    // A section the build no longer has leaves the context with it.
    for (const label of [...current.keys()]) {
      if (built.has(label)) continue;
      current.delete(label);
      context.removeBlock(label);
    }
    for (const { label, text, description, maxTokens } of sections) {
      if (current.has(label)) {
        current.set(label, text);
        continue;
      }
      // A block the context already has under this label (the app's own)
      // stays as it is: the section is left out, with a warning, rather
      // than failing the turn. It is tried again on the next build.
      current.set(label, text);
      try {
        await context.addBlock({
          label,
          ...(description !== undefined && { description }),
          ...(maxTokens !== undefined && { maxTokens }),
          whenChanged: "remind",
          provider: { get: async () => current.get(label) ?? null }
        });
      } catch (error) {
        current.delete(label);
        console.warn(
          `ThinkHarness left out the extension prompt section "${label}": the session's context already has a block with that label`,
          error
        );
      }
    }
  }

  /**
   * The agent, its instance, its conversation and the turn, as telemetry
   * settings in the shape the installed AI SDK major reads. What
   * `beforeTurn` set (`given`) wins.
   */
  #telemetryOf(
    turn: TurnContext,
    given: Record<string, unknown> | undefined
  ): {
    tracing: ThinkTracing | undefined;
    telemetry: Record<string, unknown>;
  } {
    const tracing = this.#options.tracing?.({
      session: turn.session,
      operationId: turn.operationId,
      continuation: turn.placed.continues
    });
    const telemetry: Record<string, unknown> = {};
    if (tracing === undefined && given === undefined) {
      return { tracing, telemetry };
    }
    const givenMetadata =
      typeof given?.metadata === "object" && given.metadata !== null
        ? (given.metadata as Record<string, unknown>)
        : {};
    const base = {
      ...given,
      metadata: { ...tracing?.metadata, ...givenMetadata }
    } as never;
    const identity = {
      className: tracing?.agentName ?? "",
      agentId: tracing?.agentId ?? "",
      conversationId: tracing?.conversationId ?? "",
      ...(tracing?.turn !== undefined && { turn: tracing.turn })
    };
    if (USES_AI_SDK_V7_TELEMETRY) {
      const { options, runtimeContext } = turnTelemetryV7(base, identity);
      telemetry.telemetry = options;
      telemetry.runtimeContext = runtimeContext;
    } else {
      telemetry.experimental_telemetry = turnTelemetryV6(base, identity);
    }
    return { tracing, telemetry };
  }

  /**
   * `work` as a grouping span the chat module (or this harness) names, with
   * `given` and then the turn's attributes as this harness's own spans
   * carry them. With no tracing asked for, `work` alone. `work` may answer
   * at once or later: what it returns is returned.
   */
  #groupedNow<T>(
    name: string,
    phase: string,
    turn: {
      session: ThinkSessionId;
      operationId: string;
      continuation: boolean;
      origin?: "submission" | "tool-answer";
    },
    given: Readonly<Record<string, string | number | boolean | undefined>>,
    work: () => T
  ): T {
    const tracing = this.#options.tracing?.(turn);
    if (tracing === undefined) return work();
    const attributes: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(given)) {
      if (value !== undefined) attributes[key] = value;
    }
    // SAFETY: `withSpan` returns what `work` returns, or its promise.
    return (tracing.tracer ?? tracer).withSpan(
      name,
      {
        ...agentSpanAttributes({
          agentClassName: tracing.agentName ?? "",
          sessionId: tracing.conversationId ?? "",
          sessionName: tracing.agentId
        }),
        "cloudflare.agents.operation.name": name,
        "cloudflare.agents.storage.grouped": true,
        "cloudflare.agents.storage.system": "durable_object",
        "cloudflare.agents.storage.phase": phase,
        "cloudflare.agents.component": "think",
        ...attributes,
        ...turnAttributes(tracing.turn)
      },
      work
    ) as T;
  }

  /**
   * `work` as a grouping span of the SDK's own, with the attributes the
   * Agent's spans of that kind carry (the storage phase they group, the
   * agent's name) and no operation name. With no tracing asked for,
   * `work` alone.
   */
  #grouped<T>(
    name: string,
    phase: string,
    turn: {
      session: ThinkSessionId;
      operationId: string;
      continuation: boolean;
      origin?: "submission" | "tool-answer";
    },
    attributes: (
      tracing: ThinkTracing
    ) => Record<string, string | number | boolean>,
    work: () => Promise<T>
  ): Promise<T> {
    const tracing = this.#options.tracing?.(turn);
    if (tracing === undefined) return work();
    return Promise.resolve(
      (tracing.tracer ?? tracer).withSpan(
        name,
        {
          // What the Agent's own grouping spans carry, from what the host
          // says of itself.
          ...agentSpanAttributes({
            agentClassName: tracing.agentName ?? "",
            sessionId: tracing.conversationId ?? "",
            sessionName: tracing.agentId
          }),
          "cloudflare.agents.operation.name": name,
          "cloudflare.agents.storage.grouped": true,
          "cloudflare.agents.storage.system": "durable_object",
          "cloudflare.agents.storage.phase": phase,
          "cloudflare.agents.component": "think",
          ...attributes(tracing)
        },
        work
      )
    );
  }

  /**
   * A submission's attempt as think 0.24 grouped it: `chat_submission`
   * with `execute_chat_submission` inside it, around the whole attempt.
   */
  /** The submissions whose attempt is running in this isolate. */
  readonly #submissionAttempts = new Set<string>();

  #asSubmission<T>(run: TaskStep, work: () => Promise<T>): Promise<T> {
    const [session, operationId] = this.#operationOf(run.id);
    const turn = {
      session,
      operationId,
      continuation: false,
      origin: "submission" as const
    };
    // Held while the attempt runs, for the spans opened inside it.
    const key = submissionAttemptKey(session, operationId);
    this.#submissionAttempts.add(key);
    const attempt = () =>
      work().finally(() => this.#submissionAttempts.delete(key));
    const attributes = () => ({
      "cloudflare.agents.turn.request_id": operationId,
      "cloudflare.agents.turn.trigger": "submission",
      "cloudflare.agents.turn.admission": "execute-submission"
    });
    return this.#grouped(
      "chat_submission",
      "submission",
      turn,
      attributes,
      () =>
        this.#grouped(
          "execute_chat_submission",
          "submission",
          turn,
          attributes,
          attempt
        )
    );
  }

  /**
   * `work`, which builds an attempt before its first model call (its
   * tools, its prompt), as a `prepare_agent` span with the turn's
   * attributes: a reader sees the setup apart from the model call.
   */
  #prepared<T>(
    session: ThinkSessionId,
    operationId: string,
    continuation: boolean,
    work: () => Promise<T>,
    /** A tool's answer started it (its placement knows). */
    answered = false
  ): Promise<T> {
    // Opened before the host has heard of the turn: it is told what
    // started the operation, so it names the turn as it will. Known from
    // the attempt that is running (no read of the run).
    const origin = answered
      ? ("tool-answer" as const)
      : this.#submissionAttempts.has(submissionAttemptKey(session, operationId))
        ? ("submission" as const)
        : undefined;
    return this.#grouped(
      "prepare_agent",
      "turn",
      { session, operationId, continuation, ...(origin && { origin }) },
      (tracing) => turnAttributes(tracing.turn),
      work
    );
  }

  /**
   * The attempt's operation span, opened at its first use: a tool the
   * attempt runs before its first model call (an approved call a
   * continuation starts with) is under it too. Named for the agent; its
   * model and request are written at the first model call.
   */
  #traceOf(
    turn: TurnContext,
    /** The telemetry settings of the model call that opens it, if one does. */
    given?: Record<string, unknown>
  ): AISDKOperationTrace {
    if (turn.live.trace) return turn.live.trace;
    const { tracing, telemetry: own } = this.#telemetryOf(turn, undefined);
    const telemetry = given ?? own;
    const trace = openAISDKOperation(
      { wrapLanguageModel },
      {
        options: {
          storeMessages: tracing?.storeMessages ?? false,
          storeTools: tracing?.storeTools ?? false
        },
        tracer: tracing?.tracer ?? tracer
      },
      // SAFETY: the telemetry settings alone: what names the span.
      telemetry as never
    );
    turn.live.trace = trace;
    // A stop ends the span at the stop itself, cancelled, as a wrapped
    // `streamText` call ends its own: not when the attempt has cleaned up
    // after it (the kept reply is read first), which can be after the
    // request that carried the stop is over, and a span still open then
    // reaches an exporter with its name alone. Ending it again later is a
    // no-op.
    const cancelled = () =>
      trace.fail(
        new DOMException("The operation was aborted.", "AbortError"),
        tracedTotals(turn.live)
      );
    if (turn.run.signal.aborted) cancelled();
    else turn.run.signal.addEventListener("abort", cancelled, { once: true });
    return trace;
  }

  /**
   * `tool` with its run traced: an `execute_tool` span, with the input and
   * output when the host asked for them to be stored.
   */
  #tracedTool<T>(
    toolName: string,
    tool: T,
    trace?: AISDKOperationTrace,
    /** The call, when a person approved it: its span says so. */
    approvedCallId?: string
  ): T {
    const tracing = this.#options.tracing?.();
    const metadata = tracing?.metadata;
    const text = (value: unknown) =>
      typeof value === "string" ? value : undefined;
    // SAFETY: `wrapTools` returns the record it was given, each tool
    // wrapped in place of itself.
    const traced = (
      wrapTools(
        tracing?.tracer ?? tracer,
        { [toolName]: tool },
        tracing?.storeTools ?? false,
        {
          agentName: tracing?.agentName,
          agentId: tracing?.agentId ?? text(metadata?.agentId),
          conversationId:
            tracing?.conversationId ?? text(metadata?.conversationId)
        },
        false,
        approvedCallId === undefined
          ? undefined
          : new Map([[approvedCallId, toolName]])
      ) as Record<string, T>
    )[toolName];
    // Under the attempt's operation span, when it has one: the tool's span
    // is its child.
    const execute = (traced as { execute?: unknown }).execute;
    if (trace === undefined || typeof execute !== "function") return traced;
    return {
      ...traced,
      execute: (...args: unknown[]) =>
        trace.run(() =>
          (execute as (...given: unknown[]) => unknown).apply(traced, args)
        )
    };
  }

  /** A session's tools, its client's included, and its options' prompt. */
  async #build(session: ThinkSessionId): Promise<SessionBuild> {
    const { tools, system, remind, allSections } =
      await this.#extensions.build(session);
    const declared =
      this.#unstoredTools.get(session) ??
      (await this.#handle(session).internal_config(CLIENT_TOOLS_KEY));
    // A client's declaration that is not a list declares nothing.
    const parsed: unknown = declared === null ? [] : JSON.parse(declared);
    // SAFETY: the list a client declared, as `enqueue` stored it; before
    // this value existed the harness store read it the same way.
    const clientTools = Array.isArray(parsed)
      ? (parsed as ClientToolSchema[])
      : [];
    const client = createToolsFromClientSchemas(clientTools);
    // Client tools go last, as in Think: a client tool with the name of a
    // server tool replaces it for this turn. Its call is the client's to
    // run, so the server's execute and approval policy do not apply to it.
    const merged: ToolSet = { ...tools, ...client };
    const overrides = new Map<string, Override>();
    for (const name of Object.keys(client)) {
      if (Object.hasOwn(tools, name)) {
        overrides.set(name, { executor: "client", replaced: tools[name] });
      }
    }
    return {
      tools: merged,
      system,
      remind,
      allSections,
      clientTools,
      overrides
    };
  }

  /**
   * Persist messages and operation changes in one transaction; with a
   * stream id, the transaction also settles and discards that stream (the
   * cutover), so an eviction leaves either the stream or the message.
   */
  async #commit(
    run: TaskStep | undefined,
    session: ThinkSessionId,
    streamId: string | undefined,
    writes: (put: Put) => void
  ): Promise<void> {
    // A cancelled attempt may still be unwinding (a hook it awaited, a tool
    // that ignores its signal); it writes nothing more. Checked in the same
    // synchronous block as the write, so nothing lands between the two.
    if (run?.signal.aborted) throw run.signal.reason;
    const sync = this.#handle(session).__DO_NOT_USE_WILL_BREAK__sync();
    const afters: (() => Promise<void>)[] = [];
    const ids: string[] = [];
    const commit = () => {
      afters.length = 0;
      ids.length = 0;
      writes((message, options = {}) => {
        ids.push(message.id);
        afters.push(
          sync.upsert(asSessionMessage(message), {
            ...(options.parentId !== undefined && {
              parentId: options.parentId
            }),
            source: options.source ?? "server"
          }).after
        );
      });
    };
    try {
      const settled =
        streamId !== undefined &&
        this.#streams
          .__DO_NOT_USE_WILL_BREAK__sync()
          .settle(streamId, "completed", null, { commit, discard: true });
      if (!settled) this.lifecycle.storage.transactionSync(commit);
    } catch (error) {
      // The transaction rolled back, but the session's caches counted it.
      sync.abandon();
      throw error;
    }
    const release = this.#markOwn(session, ids);
    try {
      for (const after of afters) await after();
    } finally {
      release();
    }
  }

  /**
   * The default Streams tables' synchronous operations, when those tables
   * exist: an earlier version of the host streamed into them. The instance
   * is never started here, so it records no schema under the harness's id.
   */
  #defaultStreams() {
    if (!hasTable(this.lifecycle.storage.sql, "cf_agents_streams")) {
      return undefined;
    }
    if (!this.#sharedStreams) {
      this.#sharedStreams = new Streams({ maxChunkBytes: REPLAY_ITEM_BYTES });
      bindLifecycleCapability(this.#sharedStreams, this.lifecycle);
    }
    return this.#sharedStreams.__DO_NOT_USE_WILL_BREAK__sync();
  }

  /**
   * @internal The newest stream tagged `tag` that an earlier version of the
   * host kept in the default Streams tables (a reply it was streaming,
   * tagged with its request), moved into the harness's own so the host's
   * stream code reads it. Nothing when there is none.
   *
   * @returns The stream's id.
   */
  async adoptStreamTagged(tag: string): Promise<string | undefined> {
    await this.lifecycle.ready();
    const [row] = this.#defaultStreams()?.rowsByTag(tag) ?? [];
    return row && this.#adoptStream(row.stream_id) ? row.stream_id : undefined;
  }

  /**
   * Move stream `streamId` out of the default Streams tables into the
   * harness's own, in one transaction: its row and its chunks as they are
   * (times included), then deleted there. Through the default instance's
   * synchronous operations only: it is never started here, so it records
   * no schema under the harness's id.
   *
   * @returns Whether there was such a stream.
   */
  #adoptStream(streamId: string): boolean {
    const from = this.#defaultStreams();
    if (!from) return false;
    const row = from.getStream(streamId);
    if (!row) return false;
    const to = this.#streams.__DO_NOT_USE_WILL_BREAK__sync();
    this.lifecycle.storage.transactionSync(() => {
      to.importStream({
        streamId,
        state: row.state,
        tag: row.tag,
        // SAFETY: stream metadata is JSON the harness wrote.
        metadata:
          row.metadata === null
            ? undefined
            : (JSON.parse(row.metadata) as Record<string, StreamJson>),
        chunkCount: row.chunk_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        closedAt: row.closed_at
      });
      for (let seq = 0; ;) {
        const rows = from.readChunks(streamId, seq, READ_PAGE);
        for (const chunk of rows) {
          // SAFETY: each stored chunk is a segment the harness wrote.
          to.importChunk(
            streamId,
            JSON.parse(chunk.chunk) as StreamJson,
            chunk.created_at
          );
        }
        if (rows.length < READ_PAGE) break;
        seq = (rows.at(-1)?.seq ?? seq) + 1;
      }
      from.deleteUnchecked(streamId);
    });
    // The last stream the release left there: its tables go.
    dropEmptyReleaseStreams({
      sql: this.lifecycle.storage.sql,
      kv: this.lifecycle.storage.kv
    });
    return true;
  }

  /**
   * Every chunk a run's stream holds, without waiting for more. A stream
   * the harness's own instance lacks may be in the default Streams tables,
   * where earlier versions kept it (and still do after a rollback): it is
   * moved here first.
   */
  /**
   * The chunks of run `runId`'s reply stream, without those an earlier
   * attempt streamed and recovery discarded (`persist: false`).
   */
  #turnChunks(runId: string): UIMessageChunk[] {
    const chunks = this.#streamChunks(chatTurnStreamId(runId));
    const discarded = this.#discardedOf(runId);
    return discarded > 0 ? chunks.slice(discarded) : chunks;
  }

  /** How many of run `runId`'s first stream chunks recovery discarded. */
  #discardedOf(runId: string): number {
    return (
      this.#tasks.checkpointOf<number>(runId, CHAT_DISCARDED_CHECKPOINT) ?? 0
    );
  }

  #streamChunks(streamId: string | null | undefined): UIMessageChunk[] {
    if (streamId == null) return [];
    const streams = this.#streams.__DO_NOT_USE_WILL_BREAK__sync();
    if (!streams.getStream(streamId) && !this.#adoptStream(streamId)) {
      return [];
    }
    const chunks: UIMessageChunk[] = [];
    let from = 0;
    for (;;) {
      const rows = streams.readChunks(streamId, from, READ_PAGE);
      for (const row of rows) {
        // SAFETY: a stored chunk is a UI message chunk, or a segment of
        // them as released versions wrote it.
        const stored = JSON.parse(row.chunk) as
          | UIMessageChunk
          | UIMessageChunk[];
        if (Array.isArray(stored)) chunks.push(...stored);
        else chunks.push(stored);
      }
      if (rows.length < READ_PAGE) return chunks;
      from = (rows.at(-1)?.seq ?? from) + 1;
    }
  }
}

/**
 * Rebuild a message from the chunks of a model call, applied on top of the
 * message as it was before the call.
 */
function accumulate(
  messageId: string,
  existing: UIMessage | undefined,
  chunks: readonly UIMessageChunk[]
): UIMessage | undefined {
  if (chunks.length === 0) return existing;
  const accumulator = new StreamAccumulator({
    messageId: existing?.id ?? messageId,
    continuation: existing !== undefined,
    ...(existing && {
      existingParts: existing.parts,
      ...(isRecord(existing.metadata) && {
        existingMetadata: existing.metadata
      })
    })
  });
  for (const chunk of chunks) {
    // SAFETY: StreamChunkData is the loose JSON view of a UI message chunk.
    accumulator.applyChunk(chunk as unknown as StreamChunkData);
  }
  const message = accumulator.toMessage();
  return { ...message, role: "assistant" };
}

/**
 * Stop iterating as soon as `signal` aborts, even if the source never
 * notices: a model stream that ignores its abort signal must not hold an
 * aborted turn open.
 */
async function* untilAborted<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let onAbort: () => void = () => {};
  const aborted = new Promise<"aborted">((resolveAbort) => {
    onAbort = () => resolveAbort("aborted");
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  let finished = false;
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === "aborted") return;
      if (next.done) {
        finished = true;
        return;
      }
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Aborted, or left by the caller (an in-band error): release the
    // source without waiting on it.
    if (!finished) void iterator.return?.().catch(() => {});
  }
}

/**
 * A model call's error without an app's classifier, as Think reads it: a
 * rate limit (429), a provider's transient failure (408, 5xx, overloaded)
 * and a platform transient are tried again; everything else ends the turn.
 */
/**
 * A message as a read of its row returns it: what JSON keeps of it (a `Date`
 * in its metadata is the string that was stored).
 */
function asStored(message: UIMessage): UIMessage {
  return JSON.parse(JSON.stringify(message)) as UIMessage;
}

/**
 * The longest reply text a run's result carries, in UTF-16 code units: under
 * the result's limit whatever its characters are (one that JSON escapes
 * takes six bytes). A longer one is read from
 * the reply's message.
 */
const RESULT_TEXT_UNITS = 150_000;

/** What the parked-calls annotation holds when its text is in pieces. */
const PARKED_PIECES_MARK = "#pieces:";

/** How many pieces a stored parked-calls annotation says its text is in. */
function parkedPieces(stored: string | undefined): number {
  return stored?.startsWith(PARKED_PIECES_MARK)
    ? Number(stored.slice(PARKED_PIECES_MARK.length))
    : 0;
}

/** The annotation kind of a piece of the parked calls (from 1). */
function parkedPieceKind(piece: number): string {
  return `${PARKED_KIND}#${piece}`;
}

/** A step's result in pieces: how many further steps hold its JSON. */
const PIECES_KEY = "think:pieces";

/** JSON of this length or less fits a step whatever its characters are. */
const WHOLE_UNITS = Math.floor(MAX_SERIALIZED_BYTES / 3);

/**
 * A piece's length in UTF-16 code units. A piece is journalled as a JSON
 * string, so a character takes at most three bytes there (two for one the
 * string escapes).
 */
const PIECE_UNITS = 250_000;

const utf8 = new TextEncoder();

/**
 * Run a tool's step, journalling its result. A result larger than one step
 * holds is journalled as JSON in pieces, each a step of its own named after
 * the tool's step, so a tool's result is bounded by what the reply's message
 * can store, not by a step. A replay joins the pieces and does not run the
 * tool again.
 *
 * @returns The step's result, or `undefined` when a reset fell between the
 * step and its last piece: the result is gone and the tool has run.
 */
async function journalled(
  run: TaskStep,
  name: string,
  fn: (attempt: TaskStepAttempt) => Promise<TaskJson>
): Promise<TaskJson | undefined> {
  let whole: string | undefined;
  const recorded = await run.do(name, TOOL_STEP, async (attempt) => {
    const value = await fn(attempt);
    const json = JSON.stringify(value);
    if (
      json === undefined ||
      json.length <= WHOLE_UNITS ||
      (json.length <= MAX_SERIALIZED_BYTES &&
        utf8.encode(json).byteLength <= MAX_SERIALIZED_BYTES)
    ) {
      return value;
    }
    whole = json;
    return { [PIECES_KEY]: Math.ceil(json.length / PIECE_UNITS) };
  });
  const pieces =
    typeof recorded === "object" && recorded !== null
      ? (recorded as Record<string, unknown>)[PIECES_KEY]
      : undefined;
  if (typeof pieces !== "number") return recorded;
  // The reply's stream cannot hold a result this size either, so after a
  // reset the call looks unanswered: this names the step that has it.
  const split = run.checkpoint.get<Record<string, true>>(PIECES_KEY);
  if (split?.[name] === undefined) {
    run.checkpoint.set(PIECES_KEY, { ...split, [name]: true });
  }
  let json = "";
  let lost = false;
  for (let piece = 0; piece < pieces; piece++) {
    const held = whole;
    const part = await run.do(`${name}:piece:${piece}`, TOOL_STEP, async () =>
      held === undefined
        ? null
        : held.slice(piece * PIECE_UNITS, (piece + 1) * PIECE_UNITS)
    );
    if (typeof part === "string") json += part;
    else lost = true;
  }
  return lost ? undefined : (JSON.parse(json) as TaskJson);
}

/** The replies kept in memory between a run's end and its status report. */
const MAX_REPLIES_AT_END = 64;

function defaultErrorClass(error: unknown): ThinkErrorClass {
  const provider = classifyProviderError(error);
  return provider === "rate_limit" ||
    provider === "transient" ||
    isPlatformTransientError(error)
    ? "retry"
    : "fail";
}

/**
 * Classify the context-window overflow errors of common providers
 * (Anthropic, OpenAI, Google, Bedrock, Mistral and others) as
 * `"context-overflow"`, a platform transient error (a lost connection, a
 * storage reset, an error marked retryable) as `"retry"`, and everything
 * else as `"fail"`. Pass it as
 * `hooks.classifyError`, or call it from your own classifier.
 *
 * @param error - The model call's error.
 * @returns `"context-overflow"`, `"retry"` or `"fail"`.
 * @experimental
 */
export function classifyContextOverflow(error: unknown): ThinkErrorClass {
  let text: string;
  if (error instanceof Error) text = error.message;
  else if (typeof error === "string") text = error;
  else {
    try {
      text = JSON.stringify(error);
    } catch {
      text = String(error);
    }
  }
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return "context-overflow";
  return isPlatformTransientError(error) ? "retry" : "fail";
}

const CONTEXT_OVERFLOW_PATTERN =
  /prompt is too long|context[_ ]length[_ ]exceeded|maximum context length|exceeds the maximum number of tokens|input token count|reduce the length of|input is too long|too many (?:input )?tokens|context window/i;

/** A tool's own recovery field, or the default. */
/**
 * Whether the harness answers this call: a server tool's, or a call still
 * waiting to run whose tool this build does not have (removed while the
 * call was cut off), which is answered as no longer available. An approved
 * call to a tool the build does not have waits, as in Think: it may be a
 * client's tool the client did not declare again with the answer.
 */
function answersHere(
  tools: ToolSet,
  name: string,
  part: ToolCallPart,
  overrides: Overrides
): boolean {
  const executor = executorOf(part);
  // A client's call waits for the client, whatever the name is now.
  if (executor === "client") return false;
  // A lent tool's call is answered here: by its executor while the turn
  // that lent it runs, and as interrupted once that is gone.
  if (executor === "lent" || executor === "turn") return true;
  // A call made before the name was overridden is the replaced tool's.
  const replaced = overrides.get(name)?.replaced;
  const own = replaced ? { [name]: replaced } : tools;
  return (
    isServerTool(own, name) ||
    (!Object.hasOwn(own, name) && part.state === "input-available")
  );
}

/** What a name held in a turn's build before `beforeTurn` gave it a tool. */
type TurnBaseline = {
  readonly tool: ToolSet[string] | undefined;
  readonly override: Override | undefined;
};

/** Each build's names a `beforeTurn` tool holds now, with what they held. */
const turnBaselines = new WeakMap<SessionBuild, Map<string, TurnBaseline>>();

/** A build's names back as they were before any `beforeTurn` tool. */
function restoreTurnTools(built: SessionBuild): void {
  const baselines = turnBaselines.get(built);
  if (!baselines) return;
  for (const [name, baseline] of baselines) {
    if (baseline.tool) built.tools[name] = baseline.tool;
    else delete built.tools[name];
    if (baseline.override) built.overrides.set(name, baseline.override);
    else built.overrides.delete(name);
  }
  turnBaselines.delete(built);
}

/** The tools `beforeTurn` gave one model call, merged over a build's. */
function applyTurnTools(built: SessionBuild, given: ToolSet | undefined): void {
  if (!given) return;
  const { tools, overrides } = built;
  let baselines = turnBaselines.get(built);
  for (const [name, tool] of Object.entries(given)) {
    if (!baselines) {
      baselines = new Map();
      turnBaselines.set(built, baselines);
    }
    let baseline = baselines.get(name);
    if (!baseline) {
      baseline = {
        tool: Object.hasOwn(tools, name) ? tools[name] : undefined,
        override: overrides.get(name)
      };
      baselines.set(name, baseline);
    }
    overrides.set(name, {
      executor: isServerTool(given, name) ? "turn" : "client",
      replaced: baseline.override?.replaced ?? baseline.tool ?? tool
    });
    tools[name] = tool;
  }
}

/** Who runs a call made under a name another tool also has. */
type CallExecutor = "client" | "lent" | "turn";

/** A name's override for a turn: who runs its calls, and the tool it had. */
type Override = {
  readonly executor: CallExecutor;
  readonly replaced: ToolSet[string];
};

type Overrides = ReadonlyMap<string, Override>;

/** Where a call's chunk, and so its stored part, records its executor. */
const EXECUTOR_METADATA = "cloudflareAgents";

/** A tool call's chunk, marked with who runs it when its name is overridden. */
function withExecutor(
  chunk: UIMessageChunk,
  overrides: Overrides
): UIMessageChunk {
  if (
    overrides.size === 0 ||
    (chunk.type !== "tool-input-start" && chunk.type !== "tool-input-available")
  ) {
    return chunk;
  }
  const executor = overrides.get(chunk.toolName)?.executor;
  if (executor === undefined) return chunk;
  return {
    ...chunk,
    providerMetadata: {
      ...chunk.providerMetadata,
      [EXECUTOR_METADATA]: { executor }
    }
  };
}

/** Who a call was made for, when its name was overridden then. */
function executorOf(part: ToolCallPart): CallExecutor | undefined {
  const metadata = (part as { callProviderMetadata?: Record<string, unknown> })
    .callProviderMetadata?.[EXECUTOR_METADATA];
  const executor = isRecord(metadata) ? metadata.executor : undefined;
  return executor === "client" || executor === "lent" || executor === "turn"
    ? executor
    : undefined;
}

/**
 * The tool that runs this call here, or none: a client's call has none
 * (the client runs it), a lent tool's call has the lent tool while the
 * turn that lent it runs, and any other call the tool of its name.
 */
function toolOf(
  tools: ToolSet,
  overrides: Overrides,
  part: ToolCallPart
): ToolSet[string] | undefined {
  const name = toolNameOf(part);
  const executor = executorOf(part);
  const override = overrides.get(name);
  if (executor === "client") return undefined;
  if (executor === "lent" || executor === "turn") {
    return override?.executor === executor ? tools[name] : undefined;
  }
  // Made before the name was overridden: the replaced tool's call.
  if (override) return override.replaced;
  return Object.hasOwn(tools, name) ? tools[name] : undefined;
}

/**
 * The tools a transcript's results are shown to the model with. A tool's
 * own formatter reads what its executor returned, so a result is shown by
 * the tool that made it: a client's or a lent tool's result as it was
 * given, a result made before the name was overridden by the replaced
 * tool's formatter, and a `beforeTurn` tool's result by the turn's tool of
 * its name while it has one, as given once it has none. With no override
 * now and no such call in `messages` these are `tools` themselves.
 */
function toolsForResults(
  tools: ToolSet,
  overrides: Overrides,
  messages: readonly UIMessage[]
): ToolSet {
  // A tool-call id is not unique across replies (a provider may reuse
  // one), so each result is told by its place: a tool's results of an id,
  // in transcript order, which is the order they are converted in.
  const names = new Set(overrides.keys());
  // Found first: a transcript with no such call and no override now, which
  // is nearly every one, builds nothing.
  let marked = false;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      // Only a result is shown through a formatter: a call made under an
      // override that failed, or still waits, needs nothing.
      if (
        !isToolCallPart(part) ||
        part.state !== "output-available" ||
        executorOf(part) === undefined
      ) {
        continue;
      }
      marked = true;
      names.add(toolNameOf(part));
    }
  }
  if (names.size === 0) return tools;
  const made = new Map<string, (CallExecutor | undefined)[]>();
  if (marked) {
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts) {
        if (!isToolCallPart(part) || part.state !== "output-available") {
          continue;
        }
        const name = toolNameOf(part);
        if (!names.has(name)) continue;
        const key = resultKey(name, part.toolCallId);
        const results = made.get(key) ?? [];
        results.push(executorOf(part));
        made.set(key, results);
      }
    }
  }
  const seen = new Map<string, number>();
  const madeBy = (name: string, toolCallId: string) => {
    if (!marked) return undefined;
    const key = resultKey(name, toolCallId);
    const at = seen.get(key) ?? 0;
    seen.set(key, at + 1);
    return made.get(key)?.[at];
  };
  const shown: ToolSet = { ...tools };
  for (const name of names) {
    const current = Object.hasOwn(tools, name) ? tools[name] : undefined;
    if (!current) continue;
    const override = overrides.get(name);
    const own = override?.replaced ?? current;
    const turnTool = override?.executor === "turn" ? current : undefined;
    shown[name] = {
      ...current,
      toModelOutput: (result: {
        toolCallId: string;
        input: unknown;
        output: unknown;
      }) => {
        const executor = madeBy(name, result.toolCallId);
        const by =
          executor === undefined
            ? own
            : executor === "turn"
              ? turnTool
              : undefined;
        return by?.toModelOutput
          ? by.toModelOutput(result as never)
          : typeof result.output === "string"
            ? { type: "text", value: result.output }
            : { type: "json", value: asJson(result.output ?? null) };
      }
    } as ToolSet[string];
  }
  return shown;
}

function resultKey(name: string, toolCallId: string): string {
  return JSON.stringify([name, toolCallId]);
}

/** Whether a call is a client's to answer. */
function isClientCall(
  part: ToolCallPart,
  tools: ToolSet,
  overrides: Overrides
): boolean {
  const executor = executorOf(part);
  if (executor !== undefined) return executor === "client";
  const name = toolNameOf(part);
  // Made before the name was overridden: the replaced tool's call.
  const replaced = overrides.get(name)?.replaced;
  return !isServerTool(replaced ? { [name]: replaced } : tools, name);
}

/** Each tool's hash, made once per tool object. */
const toolHashes = new WeakMap<object, Promise<string>>();

/**
 * The tools `names` names in `tools`, the ones a request sends, each with
 * a hash of its definition as the model sees it (description, input
 * schema, input examples, provider fields).
 */
function toolFingerprint(
  tools: ToolSet,
  names: readonly string[]
): Promise<readonly { readonly name: string; readonly hash: string }[]> {
  return Promise.all(
    names.map(async (name) => ({ name, hash: await toolHash(tools[name]) }))
  );
}

/** The first 8 bytes of a text's SHA-256, as hex. */
async function textHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function toolHash(tool: ToolSet[string] | undefined): Promise<string> {
  if (!tool) return Promise.resolve("");
  let made = toolHashes.get(tool);
  if (!made) {
    made = (async () => {
      const definition = JSON.stringify({
        type: tool.type,
        description:
          typeof tool.description === "string" ? tool.description : undefined,
        inputSchema: await asSchema(tool.inputSchema).jsonSchema,
        id: "id" in tool ? tool.id : undefined,
        args: "args" in tool ? tool.args : undefined,
        providerOptions: tool.providerOptions,
        strict: "strict" in tool ? tool.strict : undefined,
        inputExamples: "inputExamples" in tool ? tool.inputExamples : undefined
      });
      return textHash(definition);
    })();
    toolHashes.set(tool, made);
  }
  return made;
}

/** The reasons the harness itself gives an operation that did not answer. */
const OWN_REASONS: ReadonlySet<string> = new Set([
  "aborted",
  "withdrawn",
  "interrupted",
  TURN_NOT_CONTINUED
]);

/** A model call's failure as the text kept for a turn that is given up. */
function boundedFailure(failure: unknown): string {
  return errorText(failure).slice(0, GAVE_UP_TEXT_MAX);
}

/**
 * A failure's message as an operation's reason. A reason is also how a
 * stop is told ("aborted", "withdrawn"): a failure whose message is one of
 * the harness's own reasons says that it is a failure.
 */
function failureReason(message: string): string {
  return OWN_REASONS.has(message) ? `Model call failed: ${message}` : message;
}

/** The tab the shared dispatch started a run for (`chat.origin`). */
function originIn(record: TaskRecord | undefined): string | undefined {
  const origin = (record?.metadata?.chat as { origin?: unknown } | undefined)
    ?.origin;
  return typeof origin === "string" ? origin : undefined;
}

/**
 * What a tool call's step keeps of its input: nothing when it ran with the
 * input its part holds (the reply has it), and the input itself when a
 * `beforeToolCall` hook changed it.
 */
function keptInput(input: unknown, called: unknown): { input?: TaskJson } {
  return input === called ? {} : { input: asJson(input) as TaskJson };
}

/** The tool, when the model may call it: one it was offered. */
function offeredTo(
  tool: ToolSet[string] | undefined
): ToolSet[string] | undefined {
  return tool && callableBy(tool, "model") ? tool : undefined;
}

function toolRecovery(tool: object): ToolRecovery {
  return "recovery" in tool && tool.recovery === "rerun" ? "rerun" : "report";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A session's `SESSION_KEY` value. */
function sessionValue(
  parent: ThinkSessionId | undefined,
  createdAt: number
): string {
  return JSON.stringify({ ...(parent !== undefined && { parent }), createdAt });
}

/** How a turn ended, from its `ended` mark and its message. */
function outcomeOf(
  ended: { readonly reason?: string },
  message: UIMessage | undefined
): OperationOutcome {
  const messageId = message && { messageId: message.id };
  if (ended.reason !== undefined) {
    return { status: "unanswered", reason: ended.reason, ...messageId };
  }
  const text = textOf(message);
  // A reply's text too long for the run's result is read from its message.
  return text.length > RESULT_TEXT_UNITS && message
    ? { status: "done", ...messageId }
    : { status: "done", text, ...messageId };
}

/** A message as the shared harness interface carries it. */
function transcriptOf(message: UIMessage, tools: ToolSet) {
  return toTranscriptMessage(message, {
    tools,
    owner: ownerOf(message.metadata)
  });
}

/**
 * Project a session event onto the shared harness interface's events.
 * `owner` is the participant who started the run the event belongs to.
 */
function toSessionEvents(
  event: ThinkSessionEvent,
  tools: ToolSet,
  owner: string | undefined
): SessionEvent[] {
  switch (event.type) {
    case "operation":
      return [{ type: "operation", status: event.status }];
    case "run-start":
      return [{ type: "run-start", operations: [event.operationId] }];
    case "run-end":
      return [{ type: "run-end", operations: [event.operationId] }];
    case "interrupted":
      return [];
    case "chunk": {
      const chunk = toResponseChunk(event.chunk, { tools, owner });
      return chunk ? [{ type: "chunk", chunk }] : [];
    }
    case "message":
      return [{ type: "message", message: transcriptOf(event.message, tools) }];
    case "reset":
      return [{ type: "reset" }];
    case "transcript":
      // The shared interface has no "re-read" event; a watch sees the
      // change in its next state.
      return [];
    case "prefix-changed":
      // Observability, not part of the conversation.
      return [];
  }
}

/**
 * One session, addressed through the harness.
 *
 * @experimental
 */
export class ThinkSession implements HarnessSession {
  readonly #harness: ThinkHarness;
  /** The session's id. */
  readonly id: ThinkSessionId;

  /**
   * @param harness - The harness that owns the session.
   * @param id - The session's id.
   */
  constructor(harness: ThinkHarness, id: ThinkSessionId) {
    this.#harness = harness;
    this.id = id;
  }

  /** Durably submit input. Resolves before the model runs. */
  async submit(
    input: ThinkInput,
    options: ThinkSubmitOptions = {}
  ): Promise<ThinkReceipt> {
    // A repeated key with no id names the operation the key started.
    const operationId =
      options.operationId ??
      (options.idempotencyKey
        ? await this.#harness.keyedOperation(this.id, options.idempotencyKey)
        : undefined) ??
      crypto.randomUUID();
    return this.#harness.enqueue(
      this.id,
      operationInput(input, operationId, options.autoContinue ?? true),
      { ...options, operationId }
    );
  }

  /** Submit and wait for the answer and the updated transcript. */
  async prompt(
    input: ThinkInput,
    options: ThinkSubmitOptions = {}
  ): Promise<ThinkPromptResponse> {
    const receipt = await this.submit(input, options);
    const result = await this.wait(receipt.operationId);
    return { ...result, messages: await this.messages() };
  }

  /**
   * Answer a user message again. The new answer is a branch beside the
   * earlier ones, which `Session.getBranches()` still reads.
   *
   * @param messageId - The user message. Default: the latest one.
   */
  regenerate(
    messageId?: string,
    options: Pick<ThinkSubmitOptions, "operationId"> = {}
  ): Promise<ThinkReceipt> {
    return this.#harness.enqueue(
      this.id,
      { kind: "regenerate", ...(messageId !== undefined && { messageId }) },
      options
    );
  }

  /** Call the model again to continue the latest message. */
  continue(
    options: Pick<ThinkSubmitOptions, "operationId"> = {}
  ): Promise<ThinkReceipt> {
    return this.#harness.enqueue(this.id, { kind: "continue" }, options);
  }

  /** Wait for an operation to settle. Aborting `signal` stops only the wait. */
  wait(
    operationId: string,
    signal?: AbortSignal
  ): Promise<ThinkOperationResult> {
    return this.#harness.wait(this.id, operationId, signal);
  }

  /**
   * Withdraw one queued operation or abort it while it runs; with no id,
   * everything open in the session.
   */
  abort(operationId?: string): Promise<boolean> {
    return this.#harness.abort(this.id, operationId);
  }

  /** Abort everything and clear the transcript, optionally leaving a note. */
  reset(handoff?: string): Promise<void> {
    return this.#harness.reset(this.id, handoff);
  }

  /** The active transcript. */
  messages(): Promise<UIMessage[]> {
    return this.#harness.messages(this.id);
  }

  /** Operations not settled yet, oldest first. */
  pending(): Promise<ThinkPendingOperation[]> {
    return this.#harness.pending(this.id);
  }

  /**
   * The running operation, with the chunks its model call has streamed so
   * far, including those an eviction left behind. Send them, then
   * `subscribe()`'s chunk events, to a client that joins mid-turn.
   */
  inFlight(): Promise<ThinkInFlight | undefined> {
    return this.#harness.inFlight(this.id);
  }

  /**
   * The answers to a message: its children in the transcript tree. A
   * regenerated answer is a branch beside the earlier ones.
   *
   * @param messageId - The message, usually a user message.
   */
  branches(messageId: string): Promise<UIMessage[]> {
    return this.#harness.branches(this.id, messageId);
  }

  /** Full-text search over this session's messages. */
  search(
    query: string,
    options?: { readonly limit?: number }
  ): Promise<SearchResult[]> {
    return this.#harness.search(this.id, query, options);
  }

  /**
   * Summarize older messages with the compaction function set in
   * `configureSession`. Resolves to null when there was nothing to compact.
   */
  compact(): Promise<CompactResult | null> {
    return this.#harness.compact(this.id);
  }

  /** Listen to the session's events in the AI SDK's vocabulary. */
  subscribe(listener: ThinkSessionListener): () => void {
    return this.#harness.subscribe(this.id, listener);
  }

  /** The shared harness interface's watch: the state, then every change. */
  watch(): Promise<SessionWatch> {
    return this.#harness.watch(this.id);
  }

  /**
   * Submit input and stream its answer to `callback`, as Think's `chat()`
   * does: `onStart`, then `onEvent` with each UI chunk as JSON, then
   * `onDone` or `onError`. Works over RPC with an `RpcTarget` callback.
   *
   * The callback lives in memory. If the object is evicted mid-turn the
   * turn still finishes, but the callback is gone; a caller that must not
   * lose the answer should `wait()` on the receipt as well.
   */
  async chat(
    input: ThinkInput,
    callback: ThinkStreamCallback,
    options: ThinkSubmitOptions = {}
  ): Promise<ThinkOperationResult> {
    // The operation the chunks belong to: the receipt's, once known, which
    // a repeated idempotency key makes an earlier one.
    let operationId =
      options.operationId ??
      (options.idempotencyKey
        ? await this.#harness.keyedOperation(this.id, options.idempotencyKey)
        : undefined) ??
      crypto.randomUUID();
    let delivered = Promise.resolve();
    const deliver = (fn: () => void | Promise<void>) => {
      delivered = delivered.then(fn).catch((error: unknown) => {
        console.error("ThinkHarness chat callback failed", error);
      });
    };
    // The caller hears the reply is done when the operation reports it,
    // after its last chunk and before the host's turn-end hook runs.
    let doneSent = false;
    /** The caller's `onDone`, once called: settled before `chat` returns. */
    let finished: Promise<void> = Promise.resolve();
    const unsubscribe = this.subscribe((event) => {
      if (event.type === "chunk" && event.operationId === operationId) {
        deliver(() => callback.onEvent(JSON.stringify(event.chunk)));
      }
      if (event.type === "interrupted" && event.operationId === operationId) {
        deliver(() => callback.onInterrupted?.());
      }
      if (
        event.type === "operation" &&
        event.status.operationId === operationId &&
        event.status.status === "done" &&
        !doneSent
      ) {
        doneSent = true;
        // Called after the last chunk was taken, and before the turn-end
        // hook. What it returns is not waited for there: a caller may wait
        // for this very operation in it, which ends only after that hook.
        deliver(() => {
          finished = Promise.resolve()
            .then(() => callback.onDone())
            .catch((error: unknown) => {
              console.error("ThinkHarness chat callback failed", error);
            });
        });
      }
    });
    try {
      // Registered before the operation can end: its turn-end hook waits
      // for what this caller is still being told.
      this.#harness.trackChatDelivery(this.id, operationId, () => delivered);
      const receipt = await this.submit(input, { ...options, operationId });
      if (receipt.operationId !== operationId) {
        this.#harness.trackChatDelivery(this.id, operationId, undefined);
        this.#harness.trackChatDelivery(
          this.id,
          receipt.operationId,
          () => delivered
        );
      }
      operationId = receipt.operationId;
      deliver(() => callback.onStart?.({ operationId: receipt.operationId }));
      const result = await this.wait(receipt.operationId);
      unsubscribe();
      await delivered;
      await finished;
      if (result.status === "done") {
        if (!doneSent) await callback.onDone();
      } else await callback.onError(result.reason ?? "unanswered");
      return result;
    } finally {
      unsubscribe();
      this.#harness.trackChatDelivery(this.id, operationId, undefined);
    }
  }

  /** One operation's status, or undefined when the id is unknown. */
  inspect(operationId: string): Promise<ThinkOperationStatus | undefined> {
    return this.#harness.inspect(this.id, operationId);
  }

  /** Whether the session has open work. */
  async busy(): Promise<boolean> {
    return (await this.pending()).length > 0;
  }
}

/**
 * Every session in this object.
 *
 * @experimental
 */
export class ThinkSessions implements HarnessSessions {
  readonly #harness: ThinkHarness;

  /** @param harness - The harness that owns the sessions. */
  constructor(harness: ThinkHarness) {
    this.#harness = harness;
  }

  /** A handle on one session. */
  get(id: ThinkSessionId): ThinkSession {
    return this.#harness.session(id);
  }

  /** A new, empty session. */
  create(): Promise<ThinkSession> {
    return this.#harness.createSession();
  }

  /** A new session that starts with `from`'s active transcript. */
  fork(from: ThinkSessionId): Promise<ThinkSession> {
    return this.#harness.fork(from);
  }

  /** Every session, with whether it has open work. */
  list(): Promise<ThinkSessionInfo[]> {
    return this.#harness.listSessions();
  }
}

/** The `system` option and the context prompt, either of which may be empty. */
function joinSystem(
  system: string | undefined,
  context: string
): string | undefined {
  if (!context) return system;
  return system ? `${system}\n\n${context}` : context;
}

/**
 * Carry a reminder that was not recorded on this request only: after the
 * last user message's own content, or as a user message of its own after
 * an assistant message.
 */
function withReminder(
  messages: UIMessage[],
  reminder: string | null
): UIMessage[] {
  if (!reminder) return messages;
  const part = { type: "text" as const, text: reminder };
  const last = messages.at(-1);
  if (last?.role === "user") {
    return [
      ...messages.slice(0, -1),
      { ...last, parts: [...last.parts, part] }
    ];
  }
  return [
    ...messages,
    {
      id: CONTEXT_REMINDER_MESSAGE_ID,
      role: "user",
      // After a partial reply the reminder rides on the continue prompt.
      parts:
        last?.role === "assistant"
          ? [{ type: "text" as const, text: CONTINUE_CHECKPOINT_PROMPT }, part]
          : [part]
    }
  ];
}
