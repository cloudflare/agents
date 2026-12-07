# Test coverage matrix

This doc does **not** redefine the testing philosophy. The layer model, scenario
lists, and release-gate reasoning live in
[`rfc-chat-recovery-foundation.md`](./rfc-chat-recovery-foundation.md) (§Testing
strategy, Layers 1–6).

## How to use / maintain this doc

- When you `skip`/quarantine a test, add it to [Skipped & quarantined](#skipped--quarantined-test-debt)
  with a reason and a target layer — don't let it rot silently.

## Layer model (recap)

| Layer   | Name                            | Runtime                                                        | Where                                                      | Runs in                                       |
| ------- | ------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------- |
| **0**   | Type-level                      | `tsrs`, `*.test-d.ts`                                          | `packages/*/src/tests-d/`, `*.test-d.ts`                   | PR + release (`check` → typecheck)            |
| **1/2** | Unit / adapter contract         | in-process vitest (Node)                                       | `src/chat/__tests__/`, `src/tests/` (pure)                 | PR (affected) + release (all)                 |
| **3**   | Workers-pool integration        | `@cloudflare/vitest-plugin` (simulated workerd, in-process DO) | `src/tests/` + `vitest.config.ts` using `cloudflareTest()` | PR (affected) + release (all)                 |
| **3b**  | React hooks (browser)           | Playwright via `@vitest/browser-playwright`, or jsdom          | `src/react-tests/`                                         | PR + release (when in package default `test`) |
| **3c**  | Browser connector e2e           | Node vitest spawning `wrangler dev`                            | `packages/agents/src/browser-tests/`                       | (excluded from default `test`)                |
| **3d**  | OpenTelemetry bridge e2e        | Node vitest, packed `agents`, `wrangler dev`, Local Explorer   | `packages/agents/src/otel-tests/`                          | **not in CI** (excluded from default `test`)  |
| **4**   | Local e2e (SIGKILL / reconnect) | Node vitest, child `wrangler dev`, persistent state dir        | `src/e2e-tests/`, `e2e/*.test.ts`                          | **nightly**                                   |
| **4b**  | Playwright app e2e              | Playwright `webServer: wrangler dev`                           | `packages/*/e2e/*.spec.ts`, `examples/*/e2e/`              | **nightly**                                   |
| **5**   | Deployed (real edge)            | `wrangler deploy` + HTTP to `*.workers.dev`                    | `deployed-recovery.test.ts`                                | **nightly schedule** / opt-in                 |
| **6**   | Release gates                   | composite                                                      | RFC checklist                                              | PR = L0–3; nightly = L4                       |

## Feature × layer matrix

### Accepted coverage gaps

- **Chat recovery orphan-persist (c) tool-approval dedup:** no real-SIGKILL L4
  e2e by design. The behavior is covered at L1/2 and L3 via
  `reconcileOrphanPartial` unit coverage and `durable-chat-recovery.test.ts`;
  the RFC progress log records the L4 gap as accepted because marginal value is
  low and harness cost is high.

## Skipped & quarantined test debt

Tracked so it doesn't rot. **Group A** is intentional opt-in (live/billable deps);
**Group B** is disabled work we still owe.

### Group A — intentional env-gates (not debt)

| Location                                             | Gate                                   | Why                                             |
| ---------------------------------------------------- | -------------------------------------- | ----------------------------------------------- |
| `ai-chat/src/e2e-tests/deployed-recovery.test.ts`    | `RUN_DEPLOYED_E2E=1`                   | Billable real deploy; nightly-schedule only     |
| `voice-providers/telnyx/tests/providers/tts.test.ts` | `TELNYX_API_KEY`                       | Live REST                                       |
| `think/src/e2e-tests/step-prompt-structured.test.ts` | `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Optional real-provider structured-output checks |

### Group B — disabled / needs fixing (OPEN)

None.

The previously-tracked Group B skips were all worked down (see resolved
table below) — most were stale comments masking trivial issues, not real harness
limitations.

### Group B — resolved

| Location                                                 | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nightly/harnesses/opencode.test.ts` (×3)                | **Fixed (L5).** The OpenCode harness ran out of Durable Object memory on opencode 2.4.3 because OpenCode decodes its 10 MB bundled models.dev catalog on the first prompt ([#3565](https://github.com/cloudflare/agents/issues/3565)). `models: { fetch: false, snapshot: false }` and `minify` bring it back under the limit, and the expected-failure mark came off.                                                        |
| `agents/src/tests/basepath.test.ts`                      | **Fixed in place (L3).** The skip's premise was wrong — HTTP custom-path routing works fine under `cloudflare:test`; the agent simply 404s unhandled paths, so the old "not 404" assertion was meaningless. Replaced with two positive tests (method+body forwarding; instance resolution via shared state).                                                                                                                  |
| `agents/src/tests/workflow-error-reporting.test.ts`      | **Fixed in place (L3).** The `step.do()`-failure case hung because the real Workflows retry backoff exceeded the test timeout. Un-skipped using the introspector's `disableRetryDelays()` — real step throw + real retry exhaustion, just without the wall-clock waits — so `waitForStatus("errored")` resolves and the auto-report path is directly covered.                                                                 |
| `agents/src/tests/workflow-integration.test.ts` (×5)     | **Fixed in place (L3).** The "durable steps + introspection RPC don't compose" comment was stale — 4 of the 5 un-skipped cleanly (incl. the `mockEvent` approval/rejection flows), and the lifecycle test only had a stale assertion (tracking advances `queued`→`running` via the first progress callback, asserted `queued`). Corrected the assertion; all 5 now run.                                                       |
| `shell/src/tests/git.test.ts` (clone)                    | **Reclassified to Group A (intentional gate).** Network works in the pool, but the case is a real clone against an external repo (the old pinned repo now 401s). Converted to an opt-in `it.skipIf` gated on `RUN_GIT_CLONE_E2E` (forwarded into the pool via `vitest.config.ts`), repinned to `octocat/Hello-World`; passes on demand. `@cloudflare/shell` has since been removed from this repo, and the test went with it. |
| `agents/src/react-tests/useAgent.test.tsx` (async query) | **Fixed in place (L3b).** Not an act-timing bug — the test simply didn't `await` the (suspending) wrapped `render`, so `IS_REACT_ACT_ENVIRONMENT` never flipped off before polling. Added the missing `await`; passes (32/32, stable across repeated runs).                                                                                                                                                                   |

## Nightly hygiene

### Proposed (needs sign-off — `nightly.yml`)

> A nightly unit safety net (`nx run-many -t test`) and an MCP conformance smoke
> were considered and **dropped** — release already runs the full matrix, and
> conformance already runs per-PR on `packages/agents/**`.
>
> The Think resume handshake is covered **deterministically at Layer 3b**
> (`think/src/react-tests/stream-resume.test.tsx`, in the default `test` run), so
> it needs **no** new Playwright/`nightly.yml` job — unlike the original plan's
> Vite+Playwright sketch.

### Already-good patterns to keep

- ai-chat Playwright jobs split deterministic vs Workers-AI suites, each with a
  Playwright `globalTimeout` < the 30-min job ceiling, so a flaky edge can't sink
  the deterministic signal or produce a no-output cancel.
- Deployed jobs are opt-in (`schedule` / repo var / `workflow_dispatch`), keeping
  billable runs off PRs.

## History

- Companion to [`rfc-chat-recovery-foundation.md`](./rfc-chat-recovery-foundation.md)
  §Testing strategy — that RFC defines the layer model; this doc
  tracks gaps.
- **Test-coverage-hardening pass:** added `useAgentToolEvents` unit coverage and a
  real-Worker agent-tool replay-on-reconnect suite
  (`agents/src/react-tests/agent-tool-replay.test.tsx`, backed by the
  `TestAgentToolStubChild` fixture), plus a deterministic Think resume-handshake
  suite (`think/src/react-tests/stream-resume.test.tsx`) — both close previously
  uncovered live-vs-replay dedupe / single-ACK invariants. The idle-connect
  transcript-delivery divergence (Think pushes; ai-chat owns via
  `getInitialMessages`) is recorded as a keep-divergent row in the chat-recovery
  RFC convergence matrix.
- **Design-reconciliation follow-up:** corrected stale RFC status lines for
  shipped Turns, sub-agent routing, and Channels work; kept the ai-chat
  `agent-tool-recovery` L4 parity coverage in the feature matrix; and documented
  the remaining accepted tool-approval-dedup SIGKILL gap separately from skipped
  test debt.
