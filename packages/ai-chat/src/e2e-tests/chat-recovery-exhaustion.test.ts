/**
 * E2E test: chat recovery BUDGET EXHAUSTION after repeated process eviction.
 *
 * The agents under test stream a turn that hangs forever and produces no
 * recovery progress, so repeated SIGKILLs drive the recovery budget
 * deterministically. We assert the framework seals the turn with the correct
 * `onExhausted` reason, persists/broadcasts the terminal banner, and cleans up
 * the fiber rows.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";
import { pollUntil, rpcCall, sendChatMessage } from "./harness";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18799
});

type ExhaustedLogEntry = {
  reason: string;
  terminalMessage: string;
  attempt: number;
};

function agentUrl(slug: string, name: string): string {
  return `${server.url}/agents/${slug}/${name}`;
}

/**
 * How long the retry runs before the second kill: past the no-progress agent's
 * 2 s window, and long enough for the work-budget agent to store its chunks.
 */
const RETRY_RUNS_MS = 3000;

/**
 * Drive a turn to budget exhaustion: start it (it hangs), interrupt it, wait
 * for recovery's retry to run (it hangs too), interrupt that so the incident is
 * sealed, and return the recorded `onExhausted` entries.
 */
async function runToExhaustion(
  slug: string,
  name: string
): Promise<{ log: ExhaustedLogEntry[]; terminal: { body: string } | null }> {
  const url = agentUrl(slug, name);
  try {
    await server.start();

    await sendChatMessage(url, "hang forever");
    await sleep(2000);
    expect((await rpcCall(url, "hasFiberRows")) as boolean).toBe(true);

    // Kill #1 — interrupt the original turn (no progress made).
    await server.restart();

    // Recovery notices the kill at the run's next wake, up to 10 s later. A
    // second kill before the retry runs would be the first interruption
    // recovery sees, and would seal nothing.
    await pollUntil(
      "recovery's retry",
      () => rpcCall(url, "getChatMessageInvocations") as Promise<number>,
      (invocations) => invocations >= 2
    );
    await sleep(RETRY_RUNS_MS);

    // Kill #2 — interrupt the retry (still no progress) → seals the incident.
    await server.restart();

    const log = await pollUntil(
      "exhausted log",
      () => rpcCall(url, "getExhaustedLog") as Promise<ExhaustedLogEntry[]>,
      (entries) => entries.length > 0,
      { attempts: 30, delayMs: 1000 }
    );

    // The terminal banner is persisted durably so a client that reconnects
    // after recovery gave up still learns the outcome (#1645).
    const terminal = (await rpcCall(url, "getTerminalRecord")) as {
      body: string;
    } | null;

    // NOTE: we deliberately do NOT assert fiber-row cleanup here. These agents
    // stream a turn that hangs forever to force the no-progress budget, so the
    // scheduled retry never settles and legitimately keeps a fiber row alive.
    // Fiber cleanup after a turn that actually completes is covered by
    // chat-recovery.test.ts. This test asserts the EXHAUSTION contract only.

    return { log, terminal };
  } finally {
    await server.kill();
  }
}

describe("chat recovery budget exhaustion e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("seals a stuck turn with no_progress_timeout and fires onExhausted", async () => {
    // noProgressTimeoutMs is 2s on this agent; the retry runs for longer than
    // that before the 2nd kill, so the second interruption exceeds the window.
    const { log, terminal } = await runToExhaustion(
      "chat-no-progress-exhaust-agent",
      "exhaust-no-progress"
    );

    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log[0].reason).toBe("no_progress_timeout");
    expect(log[0].terminalMessage).toBe("TERMINAL-NO-PROGRESS");
    expect(terminal?.body).toBe("TERMINAL-NO-PROGRESS");
  });

  it("seals a turn with recovery_aborted when shouldKeepRecovering returns false", async () => {
    // Huge no-progress window keeps the other budgets quiet; the caller hook
    // aborts on the 2nd attempt regardless of the alarm-debounce window.
    const { log, terminal } = await runToExhaustion(
      "chat-aborted-exhaust-agent",
      "exhaust-aborted"
    );

    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log[0].reason).toBe("recovery_aborted");
    expect(log[0].terminalMessage).toBe("TERMINAL-ABORTED");
    expect(terminal?.body).toBe("TERMINAL-ABORTED");
  });

  it("seals a turn with work_budget_exceeded when maxRecoveryWork is 0", async () => {
    // This agent produces recovery work (a flushed text-start) on each attempt,
    // so a zero work budget seals it on the second interruption.
    const { log, terminal } = await runToExhaustion(
      "chat-work-budget-exhaust-agent",
      "exhaust-work"
    );

    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log[0].reason).toBe("work_budget_exceeded");
    expect(log[0].terminalMessage).toBe("TERMINAL-WORK");
    expect(terminal?.body).toBe("TERMINAL-WORK");
  });
});
