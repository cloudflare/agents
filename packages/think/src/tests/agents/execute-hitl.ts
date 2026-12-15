/**
 * Test agent for the Think HITL bridge (Stage 4): an approval-gated AI SDK
 * tool inside the execute tool's sandbox pauses the run durably; the
 * built-in `approveExecution` / `rejectExecution` callables resume it and
 * replace the paused tool output in the transcript.
 *
 * The mock model:
 *  - with no execute result in the prompt, calls the `execute` tool with the
 *    code the test configured (`setExecuteCode`);
 *  - otherwise emits text reporting every execution status and orphaned
 *    execution-outcome role it can see in the prompt, so tests can assert what
 *    the model observed on each (auto-)continuation.
 */
import type { Connection } from "agents";
import type { LanguageModel, ToolSet, UIMessage } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { DECISION_TASK, decisionRunId } from "../../action-ledger";
import { Think } from "../../think";
import { createExecuteTool } from "../../tools/execute";

type HitlLanguageModelCallOptions = Parameters<
  Extract<LanguageModel, { specificationVersion: "v3" }>["doStream"]
>[0];

function promptHasExecuteResult(
  options: HitlLanguageModelCallOptions
): boolean {
  return options.prompt.some((message) => message.role === "tool");
}

function statusesInPrompt(options: HitlLanguageModelCallOptions): string[] {
  const serialized = JSON.stringify(options.prompt);
  const seen: string[] = [];
  const re = /\\?"status\\?"\s*:\s*\\?"(completed|paused|rejected|error)\\?"/g;
  for (const match of serialized.matchAll(re)) {
    if (!seen.includes(match[1])) seen.push(match[1]);
  }
  return seen;
}

function executionOutcomeRolesInPrompt(
  options: HitlLanguageModelCallOptions
): string[] {
  const roles: string[] = [];
  for (const message of options.prompt) {
    if (
      JSON.stringify(message.content).includes("[execute tool]") &&
      !roles.includes(message.role)
    ) {
      roles.push(message.role);
    }
  }
  return roles;
}

function enqueueExecuteCall(
  controller: ReadableStreamDefaultController,
  id: string,
  code: string
) {
  const json = JSON.stringify({ code });
  controller.enqueue({
    type: "tool-input-start",
    id,
    toolName: "execute"
  });
  controller.enqueue({ type: "tool-input-delta", id, delta: json });
  controller.enqueue({ type: "tool-input-end", id });
  controller.enqueue({
    type: "tool-call",
    toolCallId: id,
    toolName: "execute",
    input: json
  });
}

function createHitlMockModel(agent: ThinkExecuteHitlAgent): LanguageModel {
  let callCount = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "mock-execute-hitl",
    supportedUrls: {},
    doGenerate() {
      throw new Error("doGenerate not implemented");
    },
    doStream(options: HitlLanguageModelCallOptions) {
      callCount++;
      const step = callCount;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (step === 1 && !promptHasExecuteResult(options)) {
            const codes = agent.executeCodes();
            codes.forEach((code, i) => {
              enqueueExecuteCall(controller, `tc-exec-${step}-${i}`, code);
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 10, outputTokens: 5 }
            });
          } else {
            const id = `t-${step}`;
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({
              type: "text-delta",
              id,
              delta:
                `seen:${statusesInPrompt(options).join(",")};` +
                `execution-outcome-roles:${executionOutcomeRolesInPrompt(options).join(",")}`
            });
            controller.enqueue({ type: "text-end", id });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 20, outputTokens: 10 }
            });
          }
          controller.close();
        }
      });
      return Promise.resolve({ stream });
    }
  } as LanguageModel;
}

// Flat, RPC-serializable snapshot of an execute tool output (an `unknown`
// or recursive type would collapse the stub method's type to `never`).
// `result` and `args` are JSON-stringified when structured.
export type ExecuteOutputSnapshot = {
  status?: string;
  executionId?: string;
  result?: string | number | boolean | null;
  error?: string;
  reason?: string;
  pending?: Array<{ connector?: string; method?: string; args?: string }>;
};

type ExecutePartSnapshot = {
  toolCallId: string;
  state: string;
  output?: ExecuteOutputSnapshot;
};

function snapshotOutput(raw: unknown): ExecuteOutputSnapshot | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  return {
    status: o.status as string | undefined,
    executionId: o.executionId as string | undefined,
    result:
      o.result == null || typeof o.result === "object"
        ? o.result == null
          ? undefined
          : JSON.stringify(o.result)
        : (o.result as string | number | boolean),
    error: o.error as string | undefined,
    reason: o.reason as string | undefined,
    pending: Array.isArray(o.pending)
      ? (o.pending as Array<Record<string, unknown>>).map((p) => ({
          connector: p.connector as string | undefined,
          method: p.method as string | undefined,
          args: p.args === undefined ? undefined : JSON.stringify(p.args)
        }))
      : undefined
  };
}

export class ThinkExecuteHitlAgent extends Think {
  /** Viewers (`?role=viewer`) are readonly. */
  override shouldConnectionBeReadonly(
    _connection: Connection,
    ctx: { request: Request }
  ): boolean {
    return new URL(ctx.request.url).searchParams.get("role") === "viewer";
  }

  #codes: string[] = [`async () => await tools.deploy({ target: "prod" })`];
  #gatedCalls = 0;

  executeCodes(): string[] {
    return this.#codes;
  }

  /** The isolate is replaced: what was held in memory is gone. */
  resetForTest(): void {
    this.ctx.abort("test: reset");
  }

  async setExecuteCodes(codes: string[]): Promise<void> {
    this.#codes = codes;
  }

  /** The approval card says what is deployed, and that it is risky. */
  /** The request each `describePausedExecution` call was told. */
  private _describedRequests: string[] = [];

  async describedRequestsForTest(): Promise<string[]> {
    return this._describedRequests;
  }

  override describePausedExecution(
    pending: Array<{ args: unknown }>,
    ctx?: { requestId: string; toolCallId: string }
  ): {
    summary: string;
    risk: "high";
  } {
    if (ctx) this._describedRequests.push(ctx.requestId);
    const target = (pending[0]?.args as { target?: string } | undefined)
      ?.target;
    return { summary: `Deploy to ${target}`, risk: "high" };
  }

  override getModel(): LanguageModel {
    return createHitlMockModel(this);
  }

  override getTools(): ToolSet {
    // Agent one-liner + custom tools: state.* from the workspace, executor
    // from env.LOADER, tools.* with an approval-gated tool. needsApproval
    // maps to requiresApproval — calling it pauses the run durably.
    return {
      execute: createExecuteTool(this, {
        tools: {
          deploy: tool({
            description: "Deploy to a target (requires human approval)",
            inputSchema: z.object({ target: z.string() }),
            needsApproval: true,
            execute: async ({ target }) => {
              this.#gatedCalls++;
              return `deployed:${target}`;
            }
          })
        }
      })
    };
  }

  /**
   * Leave a codemode decision as a reset after its outcome was recorded and
   * before its terminal report leaves it.
   */
  async recordCodemodeOutcomeWithoutReportForTest(
    executionId: string,
    output: { status: string; executionId: string; result: string }
  ): Promise<void> {
    const runId = decisionRunId(`codemode_${crypto.randomUUID()}`);
    await this.tasks.importRun({
      runId,
      definition: DECISION_TASK,
      status: "completed",
      attempt: 1,
      input: {
        kind: "codemode",
        executionId,
        verdict: { approved: true },
        output
      },
      createdAt: Date.now()
    });
    this
      .sql`UPDATE cf_agents_task_runs SET notified = NULL WHERE run_id = ${runId}`;
  }

  /** Record a codemode outcome as an approval does, through its run. */
  async recordCodemodeOutcomeForTest(
    executionId: string,
    output: { status: string; executionId: string; result: string }
  ): Promise<void> {
    await this.tasks.run(
      DECISION_TASK,
      { kind: "codemode", executionId, verdict: { approved: true }, output },
      { runId: decisionRunId(`codemode_${crypto.randomUUID()}`), start: "now" }
    );
  }

  async decisionOutputCountForTest(): Promise<number> {
    return (this as unknown as { _decisionOutputs: Map<string, unknown> })
      ._decisionOutputs.size;
  }

  /** How many decision runs are stored. */
  async decisionRunCountForTest(): Promise<number> {
    return this.tasks.peekList({ definition: DECISION_TASK, limit: 1000 })
      .length;
  }

  /** Start Tasks again, as a new isolate does: undelivered reports replay. */
  async restartTasksForTest(): Promise<void> {
    await this.tasks.onStart();
  }

  /** How many times the gated tool actually executed. */
  async gatedCallCount(): Promise<number> {
    return this.#gatedCalls;
  }

  async waitUntilStableForTest(): Promise<boolean> {
    return this.waitUntilStable({ timeout: 5_000 });
  }

  /** All execute tool parts in the transcript, oldest first. */
  async executeParts(): Promise<ExecutePartSnapshot[]> {
    const out: ExecutePartSnapshot[] = [];
    for (const message of this.messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts as Array<Record<string, unknown>>) {
        if (part.type === "tool-execute") {
          out.push({
            toolCallId: part.toolCallId as string,
            state: part.state as string,
            output: snapshotOutput(part.output),
            ...(part.approvalDescriptor !== undefined && {
              approvalDescriptor: part.approvalDescriptor as Record<
                string,
                unknown
              >
            })
          });
        }
      }
    }
    return out;
  }

  /** How many assistant messages the transcript holds. */
  async assistantMessageCount(): Promise<number> {
    return this.messages.filter((message) => message.role === "assistant")
      .length;
  }

  /** Text content of the last assistant message — the model's narration. */
  async lastAssistantText(): Promise<string> {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i] as UIMessage;
      if (message.role !== "assistant") continue;
      const text = message.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join("");
      if (text) return text;
    }
    return "";
  }

  /**
   * Simulate compaction summarizing the execute tool part away: strip every
   * `tool-execute` part from the transcript.
   */
  async stripExecutePartsForTest(): Promise<void> {
    for (const message of this.messages) {
      if (message.role !== "assistant") continue;
      const parts = message.parts as Array<Record<string, unknown>>;
      if (!parts.some((p) => p.type === "tool-execute")) continue;
      const remaining = parts.filter((p) => p.type !== "tool-execute");
      await this.updateMessageInHistory({
        ...message,
        parts: (remaining.length > 0
          ? remaining
          : [{ type: "text", text: "(summarized)" }]) as UIMessage["parts"]
      } as UIMessage);
    }
  }

  /** Orphaned execution outcome notes, including their transcript role. */
  async executionOutcomeNotes(): Promise<
    Array<{
      id: string;
      role: string;
      text: string;
      metadataOrigin?: string;
    }>
  > {
    return this.messages
      .filter((message) => message.id.startsWith("exec-outcome-"))
      .map((message) => {
        const metadataOrigin =
          message.metadata &&
          typeof message.metadata === "object" &&
          "origin" in message.metadata &&
          typeof message.metadata.origin === "string"
            ? message.metadata.origin
            : undefined;
        return {
          id: message.id,
          role: message.role,
          text: (message as UIMessage).parts
            .filter((part) => part.type === "text")
            .map((part) => (part as { text: string }).text)
            .join(""),
          ...(metadataOrigin ? { metadataOrigin } : {})
        };
      });
  }

  /** Seed the system-role execution outcome produced by older Think releases. */
  async appendLegacyExecutionOutcomeForTest(
    executionId: string
  ): Promise<void> {
    await this.appendMessageToHistory({
      id: `exec-outcome-${executionId}-legacy`,
      role: "system",
      parts: [
        {
          type: "text",
          text:
            `[execute tool] The paused execution "${executionId}" was ` +
            `resolved, but its tool call is no longer in the transcript ` +
            `(it may have been compacted). Outcome: {"status":"completed"}`
        }
      ]
    } as UIMessage);
  }

  /** Expire all paused runs immediately (stage 1 `expirePaused`). */
  async expirePausedForTest(): Promise<string[]> {
    if (!this.codemode) throw new Error("no codemode runtime");
    return this.codemode.expirePaused({ maxAgeMs: 0 });
  }

  /**
   * Simulate a DO restart for the approval path: drop the in-memory handle
   * so `approveExecution` must re-derive it via `getTools()`.
   */
  async dropCodemodeHandleForTest(): Promise<void> {
    this.codemode = undefined;
  }
}
