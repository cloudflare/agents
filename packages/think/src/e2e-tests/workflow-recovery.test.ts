/**
 * E2E test: Think workflow-turn recovery + workflow-notification drain replay.
 *
 * A `ThinkWorkflow` `step.prompt` creates a durable submission (the "workflow
 * turn") and waits for the completion event delivered through the
 * workflow-notification drain. This test:
 *  1. happy path — a deterministic mock structured turn completes, the
 *     notification is drained, and the workflow resumes + completes with the
 *     validated structured output (no real LLM, no kill)
 *  2. recovery — the workflow turn is interrupted mid-stream by a SIGKILL; on
 *     restart the turn is recovered and the workflow completes with the
 *     structured output via the workflow-notification drain replay
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18813
});

const AGENT_SLUG = "think-workflow-recovery-e2-e-agent";
const GREETING = "hello from a recovered workflow turn";

type WorkflowView = { status: string; output: unknown; error: string | null };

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
    }, 15000);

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

describe("Think workflow-turn recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("completes a structured workflow turn and drains the notification (happy path)", async () => {
    const agent = "workflow-happy";

    await server.start();

    const id = (await callAgent(agent, "startGreetingWorkflow")) as string;

    const view = await pollUntil(
      "workflow status (happy)",
      () =>
        callAgent(agent, "inspectWorkflowRun", [id]) as Promise<WorkflowView>,
      (v) =>
        v.status === "complete" ||
        v.status === "errored" ||
        v.status === "terminated",
      { attempts: 90, delayMs: 1000 }
    );
    expect(view.status).toBe("complete");
    expect(view.output).toMatchObject({ greeting: GREETING });

    // The submission delivered its completion event through the
    // workflow-notification drain.
    const stats = (await callAgent(agent, "getNotificationStats")) as {
      total: number;
      delivered: number;
    };
    expect(stats.total).toBeGreaterThanOrEqual(1);
    expect(stats.delivered).toBeGreaterThanOrEqual(1);
  });

  it("completes a workflow whose structured turn was interrupted mid-stream (#1727)", async () => {
    const agent = "workflow-recovery";

    await server.start();

    const id = (await callAgent(agent, "startGreetingWorkflow")) as string;

    type Progress = { streams: number; emitted: number; total: number };
    const progress = () =>
      callAgent(agent, "getFinalAnswerProgress") as Promise<Progress>;

    // Wait until the final-answer tool input is part-way through streaming.
    const beforeKill = await pollUntil(
      "final-answer input mid-stream",
      progress,
      (p) => p.emitted >= 1,
      { attempts: 200, delayMs: 100 }
    );
    expect(beforeKill.emitted).toBeLessThan(beforeKill.total);

    // Kill mid-stream and restart with the same persist dir.
    await server.restart();

    // The kill lands inside the final-answer tool input, so recovery re-runs
    // the turn with the structured-output tool armed, and the drain delivers
    // the recovered output to the workflow.
    const view = await pollUntil(
      "workflow status (recovery)",
      () =>
        callAgent(agent, "inspectWorkflowRun", [id]) as Promise<WorkflowView>,
      (v) =>
        v.status === "complete" ||
        v.status === "errored" ||
        v.status === "terminated",
      { attempts: 120, delayMs: 1000 }
    );
    expect(view.status).toBe("complete");
    expect(view.output).toMatchObject({ greeting: GREETING });
    expect((await progress()).streams).toBeGreaterThanOrEqual(2);

    // The submission's terminal status was delivered through the
    // workflow-notification drain (replay after restart).
    const stats = (await callAgent(agent, "getNotificationStats")) as {
      total: number;
      delivered: number;
    };
    expect(stats.total).toBeGreaterThanOrEqual(1);
    expect(stats.delivered).toBeGreaterThanOrEqual(1);
  });
});
