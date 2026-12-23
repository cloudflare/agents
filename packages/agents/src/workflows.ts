/**
 * AgentWorkflow - Base class for Workflows that integrate with Agents
 *
 * Extends Cloudflare's WorkflowEntrypoint to provide seamless access to
 * the Agent that started the workflow, enabling bidirectional communication.
 *
 * @example
 * ```typescript
 * import { AgentWorkflow } from 'agents/workflows';
 * import type { MyAgent } from './agent';
 *
 * type TaskParams = { taskId: string; data: string };
 *
 * export class ProcessingWorkflow extends AgentWorkflow<MyAgent, TaskParams> {
 *   async run(event: AgentWorkflowEvent<TaskParams>, step: WorkflowStep) {
 *     // Access the originating Agent via typed RPC
 *     await this.agent.updateTaskStatus(event.payload.taskId, 'processing');
 *
 *     const result = await step.do('process', async () => {
 *       // ... processing logic
 *       return { processed: true };
 *     });
 *
 *     // Report progress to Agent (typed)
 *     await this.reportProgress({ step: 'process', status: 'complete', percent: 0.5 });
 *
 *     // Broadcast to connected clients
 *     await this.broadcastToClients({ type: 'progress', data: result });
 *
 *     return result;
 *   }
 * }
 * ```
 */

import { WorkflowEntrypoint } from "cloudflare:workers";
import type {
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepEvent
} from "cloudflare:workers";
import { getAgentByName, type Agent } from "./index";
import { renewingStub, stubRenewals } from "./stub-renewal";
import type {
  AgentWorkflowParams,
  AgentWorkflowStep,
  WorkflowCallback,
  DefaultProgress,
  WaitForApprovalOptions
} from "./workflow-types";
import { WorkflowRejectedError } from "./workflow-types";
import type {
  AgentWorkflowOrigin,
  AgentWorkflowPathStep
} from "./workflow-types";
import { isInternalJsStubProp } from "./utils";

type AgentPathInvoker = {
  _cf_invokeAgentPath(
    path: ReadonlyArray<AgentWorkflowPathStep>,
    method: string,
    args: unknown[]
  ): Promise<unknown>;
};

/**
 * WeakSet to track which prototypes have been wrapped.
 * This prevents re-wrapping on subsequent instantiations of the same class.
 */
/**
 * Start a renewed Agent stub's object before its first call: native RPC
 * reaches a synchronous method without running the Agent's startup.
 */
function ensureStarted(stub: object): Promise<void> {
  // SAFETY: every Agent exposes this internal initializer for native RPC.
  return (
    stub as { __unsafe_ensureInitialized(): Promise<void> }
  ).__unsafe_ensureInitialized();
}

const wrappedPrototypes = new WeakSet<object>();

/**
 * Base class for Workflows that need access to their originating Agent.
 *
 * @template AgentType - The Agent class type (for typed RPC access)
 * @template Params - User-defined params passed to the workflow (optional)
 * @template ProgressType - Type for progress reporting (defaults to DefaultProgress)
 * @template Env - Environment type (defaults to Cloudflare.Env)
 */
export class AgentWorkflow<
  AgentType extends Agent = Agent,
  Params = unknown,
  ProgressType = DefaultProgress,
  Env extends Cloudflare.Env = Cloudflare.Env
> extends WorkflowEntrypoint<Env, AgentWorkflowParams<Params>> {
  /**
   * The Agent stub - initialized before run() is called.
   * Use this.agent to access the Agent's RPC methods.
   */
  private _agent?: DurableObjectStub<AgentType>;

  /**
   * Workflow instance ID
   */
  private _workflowId!: string;

  /**
   * Workflow binding name (for callbacks)
   */
  private _workflowName!: string;

  /**
   * Instance-level guard to prevent double initialization.
   * Used when a subclass calls super.run() after its own run() was wrapped.
   */
  private __agentInitCalled = false;

  /**
   * Guard to prevent double error notification.
   * Set to true when reportError() is called explicitly, so the automatic
   * error catch in the run() wrapper doesn't send a duplicate notification.
   */
  private _errorReported = false;

  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);

    const proto = Object.getPrototypeOf(this);

    // Only wrap if:
    // 1. This prototype defines its own run method (hasOwnProperty)
    // 2. It hasn't been wrapped yet (WeakSet check)
    // This prevents double-wrapping inherited methods and ensures each subclass
    // that defines run() gets wrapped exactly once.
    if (Object.hasOwn(proto, "run") && !wrappedPrototypes.has(proto)) {
      const originalRun = proto.run as (
        event: WorkflowEvent<Params>,
        step: AgentWorkflowStep
      ) => Promise<unknown>;

      // Replace the prototype's run method with a wrapper that initializes
      // the agent before calling the user's implementation
      proto.run = async function (
        this: AgentWorkflow<AgentType, Params, ProgressType, Env>,
        event: WorkflowEvent<AgentWorkflowParams<Params>>,
        step: WorkflowStep
      ) {
        // Instance-level guard: only init once per instance
        // (prevents double init if super.run() is called from a subclass)
        if (!this.__agentInitCalled) {
          const {
            __agentName,
            __agentBinding,
            __workflowName,
            __agentOrigin,
            ...userParams
          } = event.payload;

          // Initialize agent connection
          await this._initAgent(
            __agentName,
            __agentBinding,
            __workflowName,
            __agentOrigin,
            event.instanceId
          );
          this.__agentInitCalled = true;

          try {
            // Pass cleaned event and wrapped step to user's implementation
            const cleanedEvent = {
              ...event,
              payload: userParams as Params
            } as WorkflowEvent<Params>;

            const wrappedStep = this.extendStep(
              this._wrapStep(step),
              cleanedEvent
            );

            return await this._runWithErrorReporting(
              originalRun,
              cleanedEvent,
              wrappedStep
            );
          } finally {
            this._disposeAgent();
          }
        }

        // If already initialized (e.g., called via super.run()),
        // just call the original with the event as-is.
        return await this._runWithErrorReporting(
          originalRun,
          event as WorkflowEvent<Params>,
          step as AgentWorkflowStep
        );
      };

      wrappedPrototypes.add(proto);
    }
  }

  /**
   * Initialize the Agent stub from workflow params.
   * Called automatically before run() executes.
   */
  private async _initAgent(
    agentName: string | undefined,
    agentBinding: string | undefined,
    workflowName: string | undefined,
    agentOrigin: AgentWorkflowOrigin | undefined,
    instanceId: string
  ): Promise<void> {
    if (!workflowName || (!agentOrigin && (!agentName || !agentBinding))) {
      throw new Error(
        "AgentWorkflow requires __agentName, __agentBinding, and __workflowName in params. " +
          "Use agent.runWorkflow() to start workflows with proper agent context."
      );
    }

    this._workflowId = instanceId;
    this._workflowName = workflowName;
    this._errorReported = false;

    // The origin payload is durably persisted in workflow params, so a workflow
    // started by an older SDK can resume against newer code (and vice versa).
    // Reject origin versions this build does not understand rather than
    // silently misreading a future shape.
    if (agentOrigin && agentOrigin.version !== 1) {
      throw new Error(
        `AgentWorkflow received an unsupported origin version (${
          (agentOrigin as { version?: unknown }).version
        }). Upgrade the "agents" package running this Workflow to match the Agent that started it.`
      );
    }

    if (agentOrigin?.kind === "facet") {
      this._agent = await this._initFacetAgent(agentOrigin);
      return;
    }

    const resolvedAgentName =
      agentOrigin?.kind === "agent" ? agentOrigin.name : agentName;
    const resolvedAgentBinding =
      agentOrigin?.kind === "agent" ? agentOrigin.binding : agentBinding;

    if (!resolvedAgentName || !resolvedAgentBinding) {
      throw new Error(
        "AgentWorkflow requires a valid Agent origin. Use agent.runWorkflow() to start workflows with proper agent context."
      );
    }

    // Get the Agent namespace from env
    const namespace = (this.env as Record<string, unknown>)[
      resolvedAgentBinding
    ] as DurableObjectNamespace<AgentType>;

    if (!namespace) {
      throw new Error(
        `Agent binding '${resolvedAgentBinding}' not found in environment`
      );
    }

    // Get the Agent stub by name. A run keeps it across steps, so it is
    // renewed after a failed call: a reset of the Agent breaks the stub.
    const agent = await getAgentByName<Cloudflare.Env, AgentType>(
      namespace,
      resolvedAgentName
    );
    this._agent = renewingStub(
      agent,
      () => namespace.get(namespace.idFromName(resolvedAgentName)),
      ensureStarted
    );
  }

  private async _initFacetAgent(
    origin: Extract<AgentWorkflowOrigin, { kind: "facet" }>
  ): Promise<DurableObjectStub<AgentType>> {
    const root = origin.path[0];
    if (!root) {
      throw new Error("AgentWorkflow facet origin requires a non-empty path");
    }

    const namespace = (this.env as Record<string, unknown>)[
      origin.rootBinding
    ] as DurableObjectNamespace<Agent> | undefined;

    if (!namespace) {
      throw new Error(
        `Agent binding '${origin.rootBinding}' not found in environment`
      );
    }

    const rootAgent = renewingStub(
      (await getAgentByName<Cloudflare.Env, Agent>(
        namespace,
        root.name
      )) as unknown as AgentPathInvoker,
      () =>
        namespace.get(
          namespace.idFromName(root.name)
        ) as unknown as AgentPathInvoker,
      ensureStarted
    );

    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (isInternalJsStubProp(prop)) return undefined;
          if (typeof prop !== "string") return undefined;
          if (prop === "fetch") {
            return () => {
              throw new Error(
                "AgentWorkflow.agent for sub-agent origins is an RPC-only stub — .fetch() is not supported. Use routeSubAgentRequest() or the /agents/{parent}/{name}/sub/{child}/{name} URL for external HTTP/WS routing."
              );
            };
          }
          return async (...args: unknown[]) =>
            rootAgent._cf_invokeAgentPath(origin.path, prop, args);
        }
      }
    ) as DurableObjectStub<AgentType>;
  }

  /**
   * Call user workflow code and report unhandled errors to the Agent.
   */
  private async _runWithErrorReporting(
    originalRun: (
      event: WorkflowEvent<Params>,
      step: AgentWorkflowStep
    ) => Promise<unknown>,
    event: WorkflowEvent<Params>,
    step: AgentWorkflowStep
  ): Promise<unknown> {
    try {
      return await originalRun.call(this, event, step);
    } catch (err) {
      await this._autoReportError(err);
      throw err;
    }
  }

  /**
   * Dispose the Agent stub owned by this workflow run.
   */
  private _disposeAgent(): void {
    const agent = this._agent;
    this._agent = undefined;
    this.__agentInitCalled = false;
    disposeIfPresent(agent);
  }

  /**
   * Wrap WorkflowStep with durable Agent communication methods.
   * Methods added to the wrapped step are idempotent and won't repeat on retry.
   *
   * Note: We add methods directly to the step object to preserve instanceof checks
   * that Cloudflare's runtime may perform on the WorkflowStep class.
   */
  private _wrapStep(step: WorkflowStep): AgentWorkflowStep {
    let stepCounter = 0;

    // Cast step to our extended type and add methods directly
    // This preserves the original object identity and instanceof relationship
    const wrappedStep = step as AgentWorkflowStep;

    // Add durable Agent methods directly to the step object
    wrappedStep.reportComplete = async <T>(result?: T): Promise<void> => {
      await step.do(`__agent_reportComplete_${stepCounter++}`, async () => {
        await this.notifyAgent({
          workflowName: this._workflowName,
          workflowId: this._workflowId,
          type: "complete",
          result,
          timestamp: Date.now()
        });
      });
    };

    wrappedStep.reportError = async (error: Error | string): Promise<void> => {
      const errorMessage = error instanceof Error ? error.message : error;
      this._errorReported = true;
      await step.do(`__agent_reportError_${stepCounter++}`, async () => {
        await this.notifyAgent({
          workflowName: this._workflowName,
          workflowId: this._workflowId,
          type: "error",
          error: errorMessage,
          timestamp: Date.now()
        });
      });
    };

    wrappedStep.sendEvent = async <T>(event: T): Promise<void> => {
      await step.do(`__agent_sendEvent_${stepCounter++}`, async () => {
        await this.notifyAgent({
          workflowName: this._workflowName,
          workflowId: this._workflowId,
          type: "event",
          event,
          timestamp: Date.now()
        });
      });
    };

    wrappedStep.updateAgentState = async (state: unknown): Promise<void> => {
      await step.do(`__agent_updateState_${stepCounter++}`, async () => {
        await this.agent._workflow_updateState("set", state);
      });
    };

    wrappedStep.mergeAgentState = async (
      partialState: Record<string, unknown>
    ): Promise<void> => {
      await step.do(`__agent_mergeState_${stepCounter++}`, async () => {
        await this.agent._workflow_updateState("merge", partialState);
      });
    };

    wrappedStep.resetAgentState = async (): Promise<void> => {
      await step.do(`__agent_resetState_${stepCounter++}`, async () => {
        await this.agent._workflow_updateState("reset");
      });
    };

    return wrappedStep;
  }

  /**
   * Extend the Agent-aware workflow step before user code receives it.
   *
   * Subclasses can override this to add framework-specific step helpers while
   * preserving the underlying WorkflowStep object identity.
   */
  protected extendStep(
    step: AgentWorkflowStep,
    _event: WorkflowEvent<Params>
  ): AgentWorkflowStep {
    return step;
  }

  /**
   * Get the Agent stub for RPC calls.
   * Provides typed access to the Agent's methods.
   *
   * After a call fails (the Agent was reset, say), the stub is replaced
   * for the next call, which first starts the Agent; that one call returns
   * a plain promise and cannot be pipelined.
   *
   * @example
   * ```typescript
   * // Call any public method on the Agent
   * await this.agent.updateStatus('processing');
   * const data = await this.agent.getData();
   * ```
   */
  get agent(): DurableObjectStub<AgentType> {
    if (!this._agent) {
      throw new Error(
        "Agent not initialized. Ensure you're accessing this.agent inside run()."
      );
    }
    return this._agent;
  }

  /**
   * Get the workflow instance ID
   */
  get workflowId(): string {
    return this._workflowId;
  }

  /**
   * Get the workflow binding name
   */
  get workflowName(): string {
    return this._workflowName;
  }

  /**
   * Automatically report an unhandled error to the Agent.
   * Skipped if reportError() was already called (prevents double notification).
   * Best-effort: notification failures are swallowed so the original error propagates.
   *
   * @param err - The caught error
   */
  private async _autoReportError(err: unknown): Promise<void> {
    if (this._errorReported) {
      return;
    }
    this._errorReported = true;
    const errorMessage = err instanceof Error ? err.message : String(err);
    try {
      await this.notifyAgent({
        workflowName: this._workflowName,
        workflowId: this._workflowId,
        type: "error",
        error: errorMessage,
        timestamp: Date.now()
      });
    } catch (_notifyErr) {
      // Best-effort: don't mask the original error
    }
  }

  /**
   * Send a notification to the Agent via RPC.
   *
   * @param callback - Callback payload to send
   */
  protected async notifyAgent(callback: WorkflowCallback): Promise<void> {
    const renewed = () =>
      (this.agent as unknown as { [stubRenewals]?: number })[stubRenewals];
    const before = renewed();
    try {
      await this.agent._workflow_handleCallback(callback);
    } catch (error) {
      // Called outside a step, nothing retries this. When it failed only
      // because the Agent was reset (the stub was renewed), make it once
      // more on the new stub; callbacks are idempotent.
      if (renewed() === before) throw error;
      await this.agent._workflow_handleCallback(callback);
    }
  }

  /**
   * Report progress to the Agent with typed progress data.
   * Triggers onWorkflowProgress() on the Agent.
   *
   * @param progress - Typed progress data
   *
   * @example
   * ```typescript
   * // Using default progress type
   * await this.reportProgress({ step: 'fetch', status: 'running' });
   * await this.reportProgress({ step: 'fetch', status: 'complete', percent: 0.5 });
   *
   * // With custom progress type
   * await this.reportProgress({ stage: 'extract', recordsProcessed: 100 });
   * ```
   */
  protected async reportProgress(progress: ProgressType): Promise<void> {
    await this.notifyAgent({
      workflowName: this._workflowName,
      workflowId: this._workflowId,
      type: "progress",
      progress: progress as DefaultProgress,
      timestamp: Date.now()
    });
  }

  /**
   * Broadcast a message to all connected WebSocket clients via the Agent.
   * This is non-durable and may repeat on workflow retry.
   *
   * @param message - Message to broadcast (will be JSON-stringified)
   */
  protected broadcastToClients(message: unknown): void {
    this.agent._workflow_broadcast(message);
  }

  /**
   * Wait for approval from the Agent.
   * Handles rejection by reporting error (durably) and throwing WorkflowRejectedError.
   *
   * @param step - AgentWorkflowStep object
   * @param options - Wait options (timeout, eventType, stepName)
   * @returns The approval metadata from approveWorkflow(), or `undefined` when
   * none was sent. Throws WorkflowRejectedError if rejected. If the wait times
   * out, the error thrown by `step.waitForEvent()` propagates unchanged.
   *
   * @example
   * ```typescript
   * const approval = await this.waitForApproval(step, { timeout: '7 days' });
   * // approval is the metadata passed to approveWorkflow(), or undefined
   * ```
   */
  protected async waitForApproval<T = unknown>(
    step: AgentWorkflowStep,
    options?: WaitForApprovalOptions
  ): Promise<T> {
    const stepName = options?.stepName ?? "wait-for-approval";
    const eventType = options?.eventType ?? "approval";
    const timeout = options?.timeout;

    // Wait for the approval event
    // Note: Call reportProgress() before this method if you want to update progress
    const event = (await step.waitForEvent(stepName, {
      type: eventType,
      timeout
    })) as WorkflowStepEvent<{
      approved: boolean;
      reason?: string;
      metadata?: T;
    }>;

    try {
      const payload = event.payload;

      // Check if rejected
      if (!payload.approved) {
        const reason = payload.reason;
        await step.reportError(reason ?? "Workflow rejected");
        throw new WorkflowRejectedError(reason, this._workflowId);
      }

      // Return the approval metadata as the result
      return payload.metadata as T;
    } finally {
      disposeIfPresent(event);
    }
  }
}

type DisposableResource = {
  [Symbol.dispose](): void;
};

function isDisposableResource(value: unknown): value is DisposableResource {
  return (
    !!value &&
    typeof value === "object" &&
    Symbol.dispose in value &&
    typeof value[Symbol.dispose] === "function"
  );
}

function disposeIfPresent(value: unknown): void {
  if (isDisposableResource(value)) {
    value[Symbol.dispose]();
  }
}

// Re-export types for convenience
export type {
  AgentWorkflowEvent,
  AgentWorkflowStep,
  WorkflowCallback,
  WorkflowCallbackType,
  WorkflowProgressCallback,
  WorkflowCompleteCallback,
  WorkflowErrorCallback,
  WorkflowEventCallback,
  DefaultProgress,
  WaitForApprovalOptions,
  ApprovalEventPayload,
  WorkflowStatus,
  WorkflowTrackingRow,
  RunWorkflowOptions,
  WorkflowEventPayload,
  WorkflowInfo,
  WorkflowQueryCriteria,
  WorkflowPage
} from "./workflow-types";

export { WorkflowRejectedError } from "./workflow-types";
