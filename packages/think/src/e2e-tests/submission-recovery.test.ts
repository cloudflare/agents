/**
 * E2E test: Think durable-submission recovery on start.
 *
 * `_recoverSubmissionsOnStart` runs as part of the DO start sequence and
 * reconciles `running` submissions abandoned by an eviction. This test drives
 * the three recovery transitions inside a real `cf dev` runtime:
 *  1. messages NOT applied → re-enqueued as `pending`
 *  2. messages applied, turn NOT recoverable → `error`
 *  3. messages applied, chat turn recoverable → left running, continuation
 *     drives it to `completed`
 *
 * Cases 1 & 2 are seeded deterministically (no kill-timing race) then a process
 * restart triggers recovery. Case 3 uses a genuine in-flight submission and a
 * mid-stream SIGKILL.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18811
});

const AGENT_SLUG = "think-submission-recovery-e2-e-agent";

type SubmissionView = { status: string; error: string | null } | null;

async function callAgent(
  agentName: string,
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  const url = `${server.url}/agents/${AGENT_SLUG}/${agentName}`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const id = crypto.randomUUID();

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC call ${method} timed out`));
    }, 10000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === "rpc" && msg.id === id) {
          clearTimeout(timeout);
          ws.close();
          if (msg.success) {
            resolve(msg.result);
          } else {
            reject(new Error(msg.error || "RPC failed"));
          }
        }
      } catch {
        // Ignore non-RPC messages
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });
}

async function pollUntil<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options?: { attempts?: number; delayMs?: number }
): Promise<T> {
  const attempts = options?.attempts ?? 30;
  const delayMs = options?.delayMs ?? 1000;
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    await sleep(delayMs);
    try {
      const value = await read();
      console.log(`[test] ${label} poll ${i + 1}:`, value);
      if (done(value)) return value;
    } catch (error) {
      lastError = error;
      console.log(`[test] ${label} poll ${i + 1}: error`);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Timed out waiting for ${label}`);
}

describe("Think submission recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("runs a submission whose messages were never applied again", async () => {
    const agent = "submission-not-applied";
    const submissionId = "sub-not-applied";
    const requestId = "req-not-applied";

    await server.start();

    // Seed a `running` submission with messages_applied_at NULL and a message id
    // absent from history (the messages-not-applied path).
    await callAgent(agent, "seedRunningSubmission", [
      submissionId,
      requestId,
      false
    ]);

    // Restart: `_recoverSubmissionsOnStart` re-runs on the next DO start.
    await server.restart();

    // The inbox runs it again as its next attempt, so the new isolate
    // reports it running.
    const log = await pollUntil(
      "submission status log (running)",
      () => callAgent(agent, "getStatusLog") as Promise<string[]>,
      (entries) => entries.includes(`${submissionId}:running`)
    );
    expect(log).toContain(`${submissionId}:running`);
  });

  it("marks an applied-but-unrecoverable submission as error", async () => {
    const agent = "submission-applied-unrecoverable";
    const submissionId = "sub-applied-error";
    const requestId = "req-applied-error";

    await server.start();

    // Seed a `running` submission with messages applied but no recoverable fiber
    // or scheduled continuation for its request id.
    await callAgent(agent, "seedRunningSubmission", [
      submissionId,
      requestId,
      true
    ]);

    await server.restart();

    const view = await pollUntil(
      "submission status (error)",
      () =>
        callAgent(agent, "getSubmission", [
          submissionId
        ]) as Promise<SubmissionView>,
      (v) => v?.status === "error"
    );
    expect(view?.status).toBe("error");
    expect(view?.error ?? "").toContain(
      "interrupted after messages were applied"
    );

    const log = (await callAgent(agent, "getStatusLog")) as string[];
    expect(log).toContain(`${submissionId}:error`);
  });

  it.each([
    { mode: "abort", facet: false },
    { mode: "output", facet: false },
    { mode: "abort", facet: true },
    { mode: "output", facet: true }
  ] as const)(
    "recovers the recorded $mode outcome after cutover (facet: $facet)",
    async ({ mode, facet }) => {
      const agent = `submission-cutover-${mode}-${facet}`;
      const submissionId = `sub-cutover-${mode}`;
      type CutoverView = {
        paused: boolean;
        status: string | null;
        events: unknown[];
        assistantMessages: number;
      };
      const inspect = () =>
        callAgent(agent, "inspectSubmissionCutover", [
          submissionId,
          facet
        ]) as Promise<CutoverView>;
      await server.start();
      await callAgent(agent, "startSubmissionAtCutover", [
        submissionId,
        mode,
        facet
      ]);
      const before = await pollUntil(
        "turn cutover before ledger settlement",
        inspect,
        (view) => view.paused,
        { delayMs: 100 }
      );
      // The hook runs once the outcome is recorded; the workflow has not been
      // told it yet.
      expect(before.status).toBe(mode === "abort" ? "aborted" : "completed");
      expect(before.events).toEqual([]);
      expect(before.assistantMessages).toBe(mode === "abort" ? 1 : 0);

      await server.restart();
      const after = await pollUntil(
        "recorded outcome delivered after restart",
        inspect,
        (view) => view.events.length > 0,
        { delayMs: 200 }
      );
      expect(after.status).toBe(mode === "abort" ? "aborted" : "completed");
      expect(after.events).toEqual([
        mode === "abort"
          ? { submissionId, status: "aborted" }
          : {
              submissionId,
              status: "completed",
              output: { greeting: "hello from a recovered workflow turn" }
            }
      ]);
      expect(after.assistantMessages).toBe(before.assistantMessages);
    }
  );

  it("leaves a recoverable in-flight submission running and continues it to completion", async () => {
    const agent = "submission-recoverable";
    const submissionId = "sub-recoverable";

    await server.start();

    await callAgent(agent, "startSubmission", [
      submissionId,
      "Tell me a long submission story"
    ]);

    // Wait until the submission is running, messages are applied, and the chat
    // recovery fiber row exists (the turn is mid-stream and recoverable).
    await pollUntil(
      "submission running with fiber",
      async () => {
        const view = (await callAgent(agent, "getSubmission", [
          submissionId
        ])) as SubmissionView;
        const messageCount = (await callAgent(
          agent,
          "getMessageCount"
        )) as number;
        const hasFibers = (await callAgent(agent, "hasFiberRows")) as boolean;
        return {
          status: view?.status ?? null,
          messageCount,
          hasFibers
        };
      },
      (s) => s.status === "running" && s.messageCount > 0 && s.hasFibers,
      { attempts: 30, delayMs: 500 }
    );

    // Kill mid-stream and restart with the same persist dir.
    await server.restart();

    // Recovery leaves the submission running; the scheduled continuation re-runs
    // the turn and drives the submission to `completed`.
    const view = await pollUntil(
      "submission status (completed)",
      () =>
        callAgent(agent, "getSubmission", [
          submissionId
        ]) as Promise<SubmissionView>,
      (v) => v?.status === "completed" || v?.status === "error",
      { attempts: 60, delayMs: 1000 }
    );
    expect(view?.status).toBe("completed");

    const log = (await callAgent(agent, "getStatusLog")) as string[];
    expect(log).toContain(`${submissionId}:completed`);
  });
});
