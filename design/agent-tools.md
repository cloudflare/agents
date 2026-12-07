# Agent Tools

Agent tools are the orchestration layer that lets a parent agent run a
chat-capable sub-agent as part of a larger operation. The shipped V1 follows
[`rfc-helper-sub-agent-orchestration.md`](./rfc-helper-sub-agent-orchestration.md).

The parent records each logical run as a Task run keyed by `runId`:
`__cf_agent_tool` for an awaited run, `__cf_agent_tool_detached` for a detached
one. The run's metadata holds the parent tool call id, child class, safe input
preview and display order (and, for a detached run, its `onFinish`, notify
source, budgets and milestone names); its result is the `RunAgentToolResult`.
The attempt in the calling isolate starts the child and follows its stream. An
attempt after a reset, or a detached run's later check, asks the child with a
bounded call and checks again on a cadence instead of holding the child's
stream, because it runs from the alarm. A detached run delivers its outcome
from one of those checks (serialized behind a chat host's lane), never from
`runAgentTool`, so no job waits on the lane. The run's terminal report delivers
only what no check could: a cancel, or a child that could not take the run. It
does so unserialized, as an explicit cancel always has, because a report may run
inline in a job, or before `runAgentTool` returns.

The React surface is intentionally headless. `applyAgentToolEvent` reconstructs
child `UIMessage.parts` from opaque chunk bodies and groups runs by parent tool
call id; `useAgentToolEvents` subscribes to the existing parent connection and
deduplicates replay/live races. Applications own layout, panels, and drill-in
UI.

Think child completion is not tied to assistant text. Assistant text is only the
default summary source for chat-like helper agents. Workflow-style Think
children can complete without text chunks and can expose durable structured
output through `getAgentToolOutput()` plus an optional `getAgentToolSummary()`
override. This keeps execution, observation, and result synthesis separate:
finishing the turn determines terminal status, child chunks are retained for UI
observation, and output/summary hooks determine what the parent receives. The
output hook is evaluated immediately after the child turn resolves, so workflow
children should commit durable output before the turn finishes and keep summaries
small enough for display.

## Tradeoffs

- Runs and facets are retained by default so refresh, drill-in, and debugging
  work after completion. Applications must call `clearAgentToolRuns()` when
  clearing chat history or enforcing retention.
- The parent registry stores input previews, not raw inputs, to avoid creating a
  second prompt store.
- AIChatAgent agent-tool turns are headless. Server-side tools work normally,
  but browser-provided client tools are not available unless the application
  models the interaction as server-side state or a separate parent-mediated
  workflow.

## History

- [`rfc-helper-sub-agent-orchestration.md`](./rfc-helper-sub-agent-orchestration.md)
  — accepted V1 direction for `runAgentTool`, `agentTool`, event forwarding,
  replay, and cleanup.
