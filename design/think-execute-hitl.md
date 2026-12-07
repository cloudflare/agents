# Think HITL Bridge for Durable Executions

**Status:** experimental (`@cloudflare/think` + `@cloudflare/codemode`)

## Problem

A `requiresApproval` connector call inside the execute tool pauses the codemode run durably. Something has to carry that pause to a human, collect the decision, and resume the run — without parking the chat turn, pinning the isolate, or inventing a second approval protocol next to the AI SDK's per-tool one.

## How It Works

The pause is **model-mediated**: `{ status: "paused", executionId, pending }` is a _normal tool output_. The step completes, the model narrates what it needs and why, and the turn ends naturally. Nothing is parked — the pause lives in the codemode facet, so DO eviction is free and the approval can arrive hours later, from another tab or device.

```
Model ── execute({code}) ──► CodemodeRuntime ──► {status:"paused", pending}
Model narrates ──► client renders an approval card from the paused output part
Client ── approveExecution(executionId) callable ──► runtime.approve()
        outcome (completed / paused-again / error) replaces the paused output
        in the transcript ──► auto-continuation ──► model sees the result
```

## Key Decisions

- **Model narrates the pause** rather than silent parking. Costs one turn of latency, but the run explains itself, the turn queue stays simple, and durability is free.
- **Pause-as-tool-output kept** from #1581 — no new protocol message; the card renders from transcript state, so refresh/reconnect/another-device all work.
- **Per-call approval granularity**: approving resumes until the _next_ gated call, which pauses again (same `executionId`, new pending action). The card re-renders.
- Ignoring the card is fine: the turn ended normally; the stale pause eventually expires via `runtime.expirePaused()` (scheduled task).

## Verification

`packages/think/src/tests/execute-hitl.test.ts` drives the full WS path with a mock model: pause → approve → output replaced → continuation sees the result; reject with reason; pause-again; double-approve idempotency; approve after expiry (graceful); approve after the in-memory handle is lost (DO restart path); concurrent paused executions; transcript args truncation vs. full args from `pendingExecutions`. Browser-session-across-pause is covered in the `agents` browser e2e suite.
