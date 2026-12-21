/**
 * Sibling-package support for `@cloudflare/think` and `@cloudflare/ai-chat`.
 * Not a public API.
 *
 * Everything here is internal: the capabilities and helpers the slim-hosts
 * work added under the chat hosts (`design/rfc-slim-hosts.md`). Nothing new
 * is exposed to apps until it has shipped inside `Think` and `AIChatAgent`
 * for a release and is shown correct. Names and shapes change without
 * notice. `scripts/public-api.ts` keeps them out of the public entry points.
 *
 * @internal
 * @packageDocumentation
 */

export { TaskSettlement } from "../tasks/settlement";
export { RECENT_MESSAGE_LIMIT } from "../sessions/core";
export { moveReleaseStreams } from "../streams/release-migration";
export {
  chatOriginIn,
  distrustHeld,
  heldTrustIn,
  originContext,
  whileConnected
} from "../chat/chat-host";
export { onlyServerToolCalls } from "../chat/tab-tool-calls";
export { SUPERSEDED_BY } from "../tasks/tasks";
export { importTaskRun, type ImportedTaskRun } from "../tasks/store";
export { setSessionConfig } from "../sessions/release-config";
export { removeReleaseTable } from "../release-migration";
export {
  GAVE_UP_TEXT_MAX,
  TURN_NOT_CONTINUED
} from "../harness/think/not-continued";
export { CONTEXT_REMINDER_MESSAGE_ID } from "../context/context";
export {
  MAX_FRAMEWORK_METADATA_BYTES,
  MAX_SERIALIZED_BYTES
} from "../tasks/serialization";
export type {
  TaskFrameworkDefinition,
  TaskRecord,
  TaskRegisterOptions
} from "../tasks/types";
export {
  KeepAlive,
  DEFAULT_KEEP_ALIVE_INTERVAL_MS,
  type KeepAliveOptions
} from "../lifecycle/keep-alive";
export {
  declareSchedules,
  listDeclaredSchedules
} from "../schedules/scheduler";
export type {
  DeclaredSchedule,
  DeclaredScheduleContext,
  DeclaredScheduleInfo,
  DeclaredSchedules,
  DeclaredSchedulesSource,
  DeclareSchedulesOptions
} from "../schedules/declared";
export type {
  DeclaredScheduleExpression,
  IntervalScheduleExpression,
  ScheduleTime,
  WallClockScheduleExpression
} from "../schedules/declared-timing";
export { declareEventLog } from "../websockets/websockets";
export {
  EventLog,
  DEFAULT_MAX_EVENT_BYTES,
  type EventLogBatch,
  type EventLogOptions
} from "../websockets/event-log";
export {
  EVENT_LOG_ERROR,
  EVENT_LOG_EVENTS,
  EVENT_LOG_RESYNC,
  EVENT_LOG_SUBSCRIBE,
  EVENT_LOG_SYNCED,
  EVENT_LOG_UNSUBSCRIBE,
  type EventLogCursor,
  type EventLogEntry,
  type EventLogErrorFrame,
  type EventLogEventsFrame,
  type EventLogResyncFrame,
  type EventLogSubscribeFrame,
  type EventLogSyncedFrame,
  type EventLogUnsubscribeFrame
} from "../websockets/event-log-protocol";
export { CF_EVENT_LOGS_KEY } from "../websockets/connection-flags";
export {
  followEventLog,
  type EventLogHandlers,
  type EventLogSocket,
  type EventLogSubscription
} from "../event-log-client";
export {
  deliveryDefinition,
  registerDeliverySink,
  releaseDelivery,
  sendDelivery,
  type DeliverySink
} from "./delivery";
export { ExtensionManager, toolsOf } from "../harness/think/extensions/manager";
export {
  loadInWorker,
  type WorkerExtension,
  type WorkerExtensionHandle
} from "../harness/think/extensions/in-worker";
export {
  EXTENSION_WORKER_RUNTIME,
  EXTENSION_WORKER_RUNTIME_VERSION
} from "../harness/think/extensions/worker-runtime.generated";
export {
  mcpConnectionsExtension,
  mcpExtension
} from "../harness/think/extensions/shipped/mcp";
export type {
  Drafts,
  ExtensionHandle,
  HookHandler,
  HookRules,
  ToolEntry,
  ToolOutcome
} from "../harness/think/extensions/types";
export { validateUrl } from "../web/url-policy";
export {
  deliverToSurfaces,
  type DeliverToSurfacesOptions
} from "../experimental/channels/deliveries";
export {
  chatSdkChannel,
  type ChatSdkAddress,
  type ChatSdkChannelOptions
} from "../experimental/channels/chat-sdk";
export { chunksOfMessage } from "./message-chunks";
export { REPLAY_PAGE_BYTES, utf8Length } from "./platform-limits";

/**
 * @internal The Tasks definition a released fiber row is carried onto (its
 * name in the run's input), for a host that looks for one it still owes.
 */
export {
  FIBER_TASK,
  legacyFiberOpen,
  legacyFiberSnapshot,
  legacyOpenFibers
} from "../fiber-runs";
export {
  openAISDKOperation,
  runInAISDKOperation,
  type AISDKOperationTrace
} from "../observability/ai/wrapper/wrap";
export { tracer as agentTracer } from "../observability/tracing/cloudflare";
export type { AgentTracer } from "../observability/tracing/tracer";
export { turnTelemetryV6 } from "../harness/think/telemetry";
export { recordingOf, resolveTracing } from "../observability/otlp/tracing";
