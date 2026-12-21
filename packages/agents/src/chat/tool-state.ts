/**
 * Tool State — shared update builders and applicator for tool part state changes.
 *
 * Used by both AIChatAgent and Think to apply tool results and approvals
 * to message parts. Each agent handles find-message, persist, and broadcast
 * in their own way; this module provides the state matching and update logic.
 */

/**
 * `part` as a failed call with `errorText`. A failed call carries no output:
 * the AI SDK rejects the whole message when an `output-error` part keeps the
 * `output` (or the `preliminary` mark) of progress the tool reported first.
 * The call's id, input and metadata are kept.
 */
export function toolPartAsError<T>(part: T, errorText: string): T {
  const {
    output: _output,
    preliminary: _preliminary,
    ...rest
  } = part as Record<string, unknown>;
  return { ...rest, state: "output-error", errorText } as T;
}

/**
 * Describes an update to apply to a tool part.
 */
export type ToolPartUpdate = {
  toolCallId: string;
  matchStates: string[];
  /**
   * When set, only a part whose `approval.id` is this matches: a provider
   * can reuse a tool-call id across replies, and the approval id tells their
   * requests apart.
   */
  approvalId?: string;
  apply: (part: Record<string, unknown>) => Record<string, unknown>;
};

/**
 * Apply a tool part update to a parts array: to every part for
 * `update.toolCallId` in one of `update.matchStates`. A legacy message can
 * hold the same call twice; leaving one copy unanswered would leave the call
 * pending for ever.
 *
 * Immutable: `parts` is not changed. Returns the new array (the same array
 * when no matched part changed) and whether one changed, or `null` when no
 * part matched.
 */
export function applyToolUpdate(
  parts: Array<Record<string, unknown>>,
  update: ToolPartUpdate
): { parts: Array<Record<string, unknown>>; changed: boolean } | null {
  let next: Array<Record<string, unknown>> | undefined;
  let matched = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (
      "toolCallId" in part &&
      part.toolCallId === update.toolCallId &&
      "state" in part &&
      update.matchStates.includes(part.state as string) &&
      (update.approvalId === undefined ||
        (part.approval as { id?: unknown } | undefined)?.id ===
          update.approvalId)
    ) {
      matched = true;
      const applied = update.apply(part);
      if (applied !== part) {
        next ??= [...parts];
        next[i] = applied;
      }
    }
  }
  if (!matched) return null;
  return next ? { parts: next, changed: true } : { parts, changed: false };
}

/**
 * Build an update descriptor for applying a tool result.
 *
 * Matches the pre-terminal states (`input-available`, `approval-requested`,
 * `approval-responded`) and sets `output-available` (with output) or
 * `output-error` (with errorText). First write wins: a part that already
 * holds a terminal result is matched and returned as the same reference, so
 * a duplicate frame, a second tab or a provider replay is an idempotent
 * no-op (`unchanged`), not a miss, and never overwrites the first result.
 */
export function toolResultUpdate(
  toolCallId: string,
  output: unknown,
  overrideState?: "output-error",
  errorText?: string
): ToolPartUpdate {
  return {
    toolCallId,
    matchStates: [
      "input-available",
      "approval-requested",
      "approval-responded",
      "output-available",
      "output-error",
      "output-denied"
    ],
    apply: (part) => {
      if (isTerminalToolState(part.state)) return part;
      return {
        ...part,
        ...(overrideState === "output-error"
          ? {
              state: "output-error",
              errorText: errorText ?? "Tool execution denied by user"
            }
          : { state: "output-available", output, preliminary: false })
      };
    }
  };
}

function isTerminalToolState(state: unknown): boolean {
  return (
    state === "output-available" ||
    state === "output-error" ||
    state === "output-denied"
  );
}

/**
 * Build an update descriptor for applying a tool approval.
 *
 * Matches parts in `input-available` or `approval-requested` state.
 * Sets state to `approval-responded` (if approved) or `output-denied` (if denied).
 */
export function toolApprovalUpdate(
  toolCallId: string,
  approved: boolean,
  approvalId?: string
): ToolPartUpdate {
  return {
    toolCallId,
    matchStates: ["input-available", "approval-requested"],
    ...(approvalId !== undefined && { approvalId }),
    apply: (part) => {
      const approval =
        typeof part.approval === "object" &&
        part.approval !== null &&
        !Array.isArray(part.approval)
          ? (part.approval as Record<string, unknown>)
          : undefined;
      const approvalId =
        typeof approval?.id === "string" ? approval.id : toolCallId;

      return {
        ...part,
        state: approved ? "approval-responded" : "output-denied",
        approval: {
          ...approval,
          id: approvalId,
          approved
        }
      };
    }
  };
}

// ── Client-interaction predicates (recovery classification) ─────────────────
//
// `@internal` — these leaf predicates are byte-identical in `AIChatAgent` and
// `Think`. The broad-vs-client-only asymmetry lives in each package's
// higher-level `hasPendingInteraction` / `hasPendingClientInteraction`
// wrappers, which both call the identical leaf, so the wrappers stay
// package-local. See `design/rfc-chat-recovery-foundation.md`.

/** A minimal message shape for the leaf tool/interaction scans. */
type ToolBatchMessage = {
  role: string;
  parts: ReadonlyArray<unknown>;
};

/** Extract a tool part's name from its `tool-<name>` / `dynamic-tool` shape. */
export function toolPartName(
  record: Record<string, unknown>
): string | undefined {
  const type = typeof record.type === "string" ? record.type : "";
  if (type === "dynamic-tool") {
    return typeof record.toolName === "string" ? record.toolName : undefined;
  }
  if (type.startsWith("tool-")) {
    return type.slice("tool-".length);
  }
  return undefined;
}

/**
 * Names of the tools in `tools` the server does not run: no `execute`, and
 * not run by the provider. An app answers a call to one of them from the
 * client, sorted so the list can be compared and stored.
 *
 * @internal
 */
export function unexecutedToolNames(tools: Record<string, unknown>): string[] {
  return Object.entries(tools)
    .filter(([, definition]) => {
      const candidate = definition as { execute?: unknown; type?: unknown };
      return (
        typeof candidate.execute !== "function" &&
        candidate.type !== "provider" &&
        candidate.type !== "provider-defined"
      );
    })
    .map(([name]) => name)
    .sort();
}

/**
 * Whether a part is still awaiting a CLIENT interaction that can genuinely
 * arrive after a restart: an `approval-requested` part (a reconnecting client
 * replays the approval) or an `input-available` part for a CLIENT tool (the SPA
 * replays the `tool-result`). A SERVER tool's `input-available` is NOT pending —
 * its `execute()` died with the isolate.
 */
export function partAwaitsClientInteraction(
  part: unknown,
  clientResolvable: ReadonlySet<string>
): boolean {
  if (typeof part !== "object" || part === null || !("state" in part)) {
    return false;
  }
  const record = part as Record<string, unknown>;
  const state = record.state;
  if (state === "approval-requested") return true;
  if (state !== "input-available") return false;
  const toolName = toolPartName(record);
  return toolName != null && clientResolvable.has(toolName);
}

/**
 * Names of the CLIENT-resolvable tools — the client-provided schemas from the
 * last request, which have no server `execute`. An interrupted `input-available`
 * part for one of these can still be resolved by the client replaying a
 * `tool-result`; a server tool's cannot.
 */
export function clientResolvableToolNames(
  tools: ReadonlyArray<{ name?: string } | null | undefined> | undefined
): Set<string> {
  const names = new Set<string>();
  for (const tool of tools ?? []) {
    if (tool?.name) names.add(tool.name);
  }
  return names;
}

/**
 * Whether the chat is waiting on a client: a tool call a client still has to
 * answer, or an approval it still has to give. The one definition both
 * `@cloudflare/ai-chat` and `@cloudflare/think` use, for apps and for
 * recovery alike.
 *
 * - In the latest stored message every `input-available` call counts,
 *   whatever its tool. A reply is stored unanswered only when its stream
 *   finished on that call, which is what a client tool does. A cut-off reply
 *   has its dead calls settled before it is stored
 *   (`settleInterruptedReply`), so the call is never a server tool whose
 *   `execute()` died. That holds for replies this version stored. An older
 *   version stored a cut-off reply as it was, so a host that can name the
 *   tools only a client can answer passes them
 *   (`clientAnswerableToolNames`), and then only those count. A dead server
 *   call in an old row is not waited on.
 * - In an earlier reply, one the conversation has moved past, only a call a
 *   client is known to own counts (`clientToolNames`, from the schemas the
 *   client sent). Nothing else there can be told apart from a dead call an
 *   older version stored, and the next turn settles it either way.
 * - In the reply that is streaming now, a server tool sits at
 *   `input-available` while it runs, so only a known client tool counts.
 * - `approval-requested` counts everywhere.
 *
 * @param input.streaming - The reply being streamed, if any. A stored copy
 *   of the same message is skipped in favor of it.
 * @param input.clientAnswerableToolNames - Every tool a client may answer,
 *   as far as the host can tell: the tools the client sent a schema for, and
 *   the tools the server declares without running them itself. `null` or
 *   absent when the host cannot tell (its tools are not visible to it), in
 *   which case any tool may be a client's.
 */
export function hasPendingToolInteraction(input: {
  messages: ReadonlyArray<ToolBatchMessage & { id?: string }>;
  streaming: (ToolBatchMessage & { id?: string }) | null | undefined;
  clientToolNames: Set<string>;
  clientAnswerableToolNames?: Set<string> | null;
}): boolean {
  const { messages, streaming, clientToolNames } = input;
  const answerable = input.clientAnswerableToolNames ?? null;
  if (
    streaming?.parts.some((part) =>
      partAwaitsClientInteraction(part, clientToolNames)
    )
  ) {
    return true;
  }
  const latest = streaming ? undefined : messages.at(-1);
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (streaming && message.id !== undefined && message.id === streaming.id) {
      continue;
    }
    for (const part of message.parts) {
      if (partAwaitsClientInteraction(part, clientToolNames)) return true;
      if (
        message === latest &&
        (part as { state?: unknown } | null)?.state === "input-available"
      ) {
        if (answerable === null) return true;
        const toolName = toolPartName(part as Record<string, unknown>);
        if (toolName != null && answerable.has(toolName)) return true;
      }
    }
  }
  return false;
}
