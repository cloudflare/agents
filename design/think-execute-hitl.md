# Think HITL Bridge for Durable Executions

**Status:** experimental (`@cloudflare/think` + `@cloudflare/codemode`)

## Problem

A `requiresApproval` connector call inside the execute tool pauses the codemode run durably. Something has to carry that pause to a human, collect the decision, and resume the run — without parking the chat turn, pinning the isolate, or inventing a second approval protocol next to the AI SDK's per-tool one.

## How It Works

The pause is **model-mediated**: `{ status: "paused", executionId, pending }` is a _normal tool output_. The step completes, the model narrates what it needs and why, and the turn ends naturally. Nothing is parked — the pause lives in the codemode facet, so DO eviction is free and the approval can arrive hours later, from another tab or device.

## Key Decisions

- **Model narrates the pause** rather than silent parking. Costs one turn of latency, but the run explains itself, the turn queue stays simple, and durability is free.
- **Pause-as-tool-output kept** from #1581 — no new protocol message; the card renders from transcript state, so refresh/reconnect/another-device all work.
- **Per-call approval granularity**: approving resumes until the _next_ gated call, which pauses again (same `executionId`, new pending action). The card re-renders.
- Ignoring the card is fine: the turn ended normally; the stale pause eventually expires via `runtime.expirePaused()` (scheduled task).
