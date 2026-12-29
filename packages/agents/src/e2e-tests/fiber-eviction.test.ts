/**
 * E2E tests: fiber recovery after real process eviction.
 *
 * These tests start `cf dev`, spawn fibers, kill the process
 * (SIGKILL — mimicking real DO eviction), restart it, and
 * verify fibers recover from their last checkpoint.
 *
 * Since workerd persists alarm state to disk (cloudflare/workerd#6104),
 * alarms set before the kill survive the restart and fire automatically.
 * Recovery is fully automatic — no manual triggerAlarm() needed.
 *
 * The test worker uses keepAliveIntervalMs: 2_000 so the alarm fires
 * within ~2s of restart instead of the default 30s.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18799
});

// ── Tests ─────────────────────────────────────────────────────────────

const RUN_FIBER_AGENT_NAME = "run-fiber-e2e";
const MANAGED_COMPLETE_KEY = "managed-complete-e2e";
const MANAGED_INTERRUPT_KEY = "managed-interrupt-e2e";
const MANAGED_WAIT_KEY = "managed-wait-e2e";

async function callAgentByPath(
  path: string,
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  const url = `${server.url}${path}`;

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

async function callRunFiberAgent(
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  return callAgentByPath(
    `/agents/run-fiber-test-agent/${RUN_FIBER_AGENT_NAME}`,
    method,
    args
  );
}

const SUB_AGENT_FIBER_PARENT_NAME = "sub-agent-fiber-e2e";
const SUB_AGENT_FIBER_CHILD_NAME = "child-fiber-e2e";
const SUB_AGENT_MANAGED_KEY = "sub-managed-e2e";

async function callSubAgentFiberParent(
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  return callAgentByPath(
    `/agents/sub-agent-fiber-parent/${SUB_AGENT_FIBER_PARENT_NAME}`,
    method,
    args
  );
}

describe("runFiber eviction e2e (no mixin)", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  async function waitForManagedFiberStatus(
    idempotencyKey: string,
    status: string
  ): Promise<{
    runCount: number;
    recoveredCount: number;
    fiber: {
      status: string;
      snapshot?: unknown;
      metadata?: Record<string, unknown>;
      idempotencyKey?: string;
    } | null;
  }> {
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const current = (await callRunFiberAgent("getManagedFiberStatus", [
          idempotencyKey
        ])) as {
          runCount: number;
          recoveredCount: number;
          fiber: {
            status: string;
            snapshot?: unknown;
            metadata?: Record<string, unknown>;
            idempotencyKey?: string;
          } | null;
        };
        console.log(
          `[test] Managed poll ${i + 1}: status=${current.fiber?.status}, running=${current.runCount}, recovered=${current.recoveredCount}`
        );
        if (current.fiber?.status === status && current.runCount === 0) {
          return current;
        }
      } catch {
        console.log(
          `[test] Managed poll ${i + 1}: error (agent may not be ready)`
        );
      }
    }
    throw new Error(`Managed fiber ${idempotencyKey} did not become ${status}`);
  }

  async function waitForChildManagedFiberStatus(
    childName: string,
    idempotencyKey: string,
    status: string
  ): Promise<{
    runCount: number;
    recoveredCount: number;
    fiber: {
      status: string;
      snapshot?: unknown;
      idempotencyKey?: string;
    } | null;
  }> {
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const current = (await callSubAgentFiberParent(
          "getChildManagedFiberStatus",
          [childName, idempotencyKey]
        )) as {
          runCount: number;
          recoveredCount: number;
          fiber: {
            status: string;
            snapshot?: unknown;
            idempotencyKey?: string;
          } | null;
        };
        console.log(
          `[test] Child managed poll ${i + 1}: status=${current.fiber?.status}, running=${current.runCount}, recovered=${current.recoveredCount}`
        );
        if (current.fiber?.status === status && current.runCount === 0) {
          return current;
        }
      } catch {
        console.log(
          `[test] Child managed poll ${i + 1}: error (agent may not be ready)`
        );
      }
    }
    throw new Error(
      `Child managed fiber ${idempotencyKey} did not become ${status}`
    );
  }

  it("should recover a runFiber after process kill via persisted alarm", async () => {
    await server.start();

    // Start a slow fiber (10 steps, 1s each)
    await callRunFiberAgent("startSlowFiber", [8]);

    // Wait for a few steps
    await sleep(3500);

    // Check that a fiber is running with checkpoint data
    const statusBefore = (await callRunFiberAgent(
      "getRunningFiberSnapshot"
    )) as {
      completedSteps: Array<{ index: number }>;
      totalSteps: number;
    } | null;
    expect(statusBefore).not.toBeNull();
    expect(statusBefore!.completedSteps.length).toBeGreaterThan(0);
    expect(statusBefore!.completedSteps.length).toBeLessThan(8);

    // Kill the server
    await server.restart();

    // Wait for the alarm to fire and recovery to complete
    // With keepAliveIntervalMs: 2s, alarm fires within ~2s
    let recovered = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const status = (await callRunFiberAgent("getFiberStatus")) as {
          hasRunningFibers: boolean;
          recoveredCount: number;
        };
        console.log(
          `[test] Poll ${i + 1}: running=${status.hasRunningFibers}, recovered=${status.recoveredCount}`
        );
        if (status.recoveredCount > 0 && !status.hasRunningFibers) {
          recovered = true;
          break;
        }
      } catch (_e) {
        console.log(`[test] Poll ${i + 1}: error (agent may not be ready)`);
      }
    }

    expect(recovered).toBe(true);

    // Verify the recovery hook was called with the snapshot
    const recoveredFibers = (await callRunFiberAgent(
      "getRecoveredFibers"
    )) as Array<{
      id: string;
      name: string;
      snapshot: unknown;
    }>;
    expect(recoveredFibers.length).toBeGreaterThanOrEqual(1);
    expect(recoveredFibers[0].name).toBe("slowSteps");
    expect(recoveredFibers[0].snapshot).not.toBeNull();
  });

  it("should recover a sub-agent runFiber after process kill via the parent alarm", async () => {
    await server.start();

    await callSubAgentFiberParent("startChildSlowFiber", [
      SUB_AGENT_FIBER_CHILD_NAME,
      8
    ]);

    await sleep(3500);

    const statusBefore = (await callSubAgentFiberParent(
      "getChildRunningFiberSnapshot",
      [SUB_AGENT_FIBER_CHILD_NAME]
    )) as {
      completedSteps: Array<{ index: number }>;
      totalSteps: number;
    } | null;
    expect(statusBefore).not.toBeNull();
    expect(statusBefore!.completedSteps.length).toBeGreaterThan(0);
    expect(statusBefore!.completedSteps.length).toBeLessThan(8);

    await server.restart();

    let recovered = false;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const status = (await callSubAgentFiberParent("getChildFiberStatus", [
          SUB_AGENT_FIBER_CHILD_NAME
        ])) as {
          hasRunningFibers: boolean;
          recoveredCount: number;
        };
        console.log(
          `[test] Sub-agent poll ${i + 1}: running=${status.hasRunningFibers}, recovered=${status.recoveredCount}`
        );
        if (status.recoveredCount > 0 && !status.hasRunningFibers) {
          recovered = true;
          break;
        }
      } catch {
        console.log(
          `[test] Sub-agent poll ${i + 1}: error (agent may not be ready)`
        );
      }
    }

    expect(recovered).toBe(true);

    const recoveredFibers = (await callSubAgentFiberParent(
      "getChildRecoveredFibers",
      [SUB_AGENT_FIBER_CHILD_NAME]
    )) as Array<{
      id: string;
      name: string;
      snapshot: unknown;
    }>;
    expect(recoveredFibers.length).toBeGreaterThanOrEqual(1);
    expect(recoveredFibers[0].name).toBe("subSlowSteps");
    expect(recoveredFibers[0].snapshot).not.toBeNull();
  });

  it("should mark a managed fiber interrupted after process kill", async () => {
    await server.start();

    const accepted = (await callRunFiberAgent("startManagedSlowFiber", [
      8,
      MANAGED_INTERRUPT_KEY,
      "interrupt"
    ])) as { accepted: boolean; status: string; idempotencyKey?: string };
    expect(accepted.accepted).toBe(true);
    expect(accepted.status).toBe("pending");

    await sleep(3500);
    const before = (await callRunFiberAgent("getManagedFiberByKey", [
      MANAGED_INTERRUPT_KEY
    ])) as {
      status: string;
      snapshot?: { completedSteps?: Array<{ index: number }> };
    };
    expect(before.status).toBe("running");
    expect(before.snapshot?.completedSteps?.length).toBeGreaterThan(0);
    expect(before.snapshot?.completedSteps?.length).toBeLessThan(8);

    await server.restart();

    const status = await waitForManagedFiberStatus(
      MANAGED_INTERRUPT_KEY,
      "interrupted"
    );
    expect(status.recoveredCount).toBeGreaterThanOrEqual(1);
    expect(status.fiber).toMatchObject({
      status: "interrupted",
      idempotencyKey: MANAGED_INTERRUPT_KEY
    });
    expect(status.fiber?.snapshot).toMatchObject({
      completedSteps: expect.any(Array),
      totalSteps: 8
    });
  });

  it("should apply managed fiber recovery results after process kill", async () => {
    await server.start();

    const accepted = (await callRunFiberAgent("startManagedSlowFiber", [
      8,
      MANAGED_COMPLETE_KEY,
      "complete"
    ])) as { accepted: boolean; status: string };
    expect(accepted).toMatchObject({ accepted: true, status: "pending" });

    await sleep(3500);
    const before = (await callRunFiberAgent("getManagedFiberByKey", [
      MANAGED_COMPLETE_KEY
    ])) as {
      status: string;
      snapshot?: { completedSteps?: Array<{ index: number }> };
    };
    expect(before.status).toBe("running");
    expect(before.snapshot?.completedSteps?.length).toBeGreaterThan(0);
    expect(before.snapshot?.completedSteps?.length).toBeLessThan(8);

    await server.restart();

    const status = await waitForManagedFiberStatus(
      MANAGED_COMPLETE_KEY,
      "completed"
    );
    expect(status.recoveredCount).toBeGreaterThanOrEqual(1);
    expect(status.fiber).toMatchObject({
      status: "completed",
      idempotencyKey: MANAGED_COMPLETE_KEY,
      metadata: { recoveredBy: "onFiberRecovered" },
      snapshot: {
        recovered: true,
        checkpoint: {
          totalSteps: 8
        }
      }
    });
  });

  it("should resolve duplicate waitForCompletion after process restart", async () => {
    await server.start();

    await callRunFiberAgent("startManagedSlowFiber", [
      8,
      MANAGED_WAIT_KEY,
      "complete"
    ]);
    await sleep(3500);
    await server.restart();

    const retry = (await callRunFiberAgent("retryManagedSlowFiberAndWait", [
      8,
      MANAGED_WAIT_KEY,
      "complete"
    ])) as {
      accepted: boolean;
      status: string;
      idempotencyKey?: string;
      snapshot?: unknown;
    };

    expect(retry).toMatchObject({
      accepted: false,
      status: "completed",
      idempotencyKey: MANAGED_WAIT_KEY,
      snapshot: {
        recovered: true,
        checkpoint: {
          totalSteps: 8
        }
      }
    });
  });

  it("should recover a sub-agent managed fiber after process kill via the parent alarm", async () => {
    await server.start();

    const accepted = (await callSubAgentFiberParent(
      "startChildManagedSlowFiber",
      [SUB_AGENT_FIBER_CHILD_NAME, 8, SUB_AGENT_MANAGED_KEY]
    )) as { accepted: boolean; status: string };
    expect(accepted).toMatchObject({ accepted: true, status: "pending" });

    await sleep(3500);
    const before = (await callSubAgentFiberParent(
      "getChildManagedFiberStatus",
      [SUB_AGENT_FIBER_CHILD_NAME, SUB_AGENT_MANAGED_KEY]
    )) as {
      fiber: {
        status: string;
        snapshot?: { completedSteps?: Array<{ index: number }> };
      } | null;
    };
    expect(before.fiber?.status).toBe("running");
    expect(before.fiber?.snapshot?.completedSteps?.length).toBeGreaterThan(0);
    expect(before.fiber?.snapshot?.completedSteps?.length).toBeLessThan(8);

    await server.restart();

    const status = await waitForChildManagedFiberStatus(
      SUB_AGENT_FIBER_CHILD_NAME,
      SUB_AGENT_MANAGED_KEY,
      "completed"
    );
    expect(status.recoveredCount).toBeGreaterThanOrEqual(1);
    expect(status.fiber).toMatchObject({
      status: "completed",
      idempotencyKey: SUB_AGENT_MANAGED_KEY,
      snapshot: {
        recovered: true,
        checkpoint: {
          totalSteps: 8
        }
      }
    });
  });
});
