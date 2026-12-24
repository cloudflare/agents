/**
 * E2E: rollback DEPTH under rapid kill/restart churn (tool-result durability).
 *
 * Reproduces the customer's "completed tool calls re-run / rollback past several
 * steps" report. A single long turn runs many `recordStep` tool steps; each
 * execution appends a ledger row. We SIGKILL + restart the server repeatedly while
 * the turn is in flight (far faster than a real ~33s deploy, matching a chaos
 * environment), then measure:
 *
 *   reRuns      = totalExecutions - uniqueIndices
 *   evictions   = recoveryCount (onChatRecovery fires once per detected eviction)
 *
 * If reRuns ≈ evictions, the framework bound holds ("at most the single
 * in-flight step re-runs per eviction") and the customer's fix is tool
 * idempotency. If reRuns >> evictions, recovery is rolling back PAST completed
 * steps — a framework reconstruction gap.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18796
});

const AGENT_SLUG = "think-tool-rollback-e2-e-agent";
const AGENT_NAME = "tool-rollback-e2e";

const TOTAL_STEPS = 30;

type LedgerStatus = {
  totalExecutions: number;
  uniqueIndices: number;
  maxIndex: number;
  duplicates: Array<{ index: number; count: number }>;
  recoveryCount: number;
  assistantMessages: number;
  hasFiberRows: boolean;
};

function sendChatMessage(text: string): Promise<void> {
  const url = `${server.url}/agents/${AGENT_SLUG}/${AGENT_NAME}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      ws.close();
      resolve();
    }, 4000);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id: crypto.randomUUID(),
          init: {
            method: "POST",
            body: JSON.stringify({
              messages: [
                {
                  id: `user-${Date.now()}`,
                  role: "user",
                  parts: [{ type: "text", text }]
                }
              ]
            })
          }
        })
      );
      setTimeout(() => {
        clearTimeout(timeout);
        ws.close();
        resolve();
      }, 2500);
    };
    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });
}

async function callAgent(
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  const url = `${server.url}/agents/${AGENT_SLUG}/${AGENT_NAME}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC ${method} timed out`));
    }, 10000);
    ws.onopen = () =>
      ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === "rpc" && msg.id === id) {
          clearTimeout(timeout);
          ws.close();
          if (msg.success) resolve(msg.result);
          else reject(new Error(msg.error || "RPC failed"));
        }
      } catch {
        // ignore non-rpc frames
      }
    };
    ws.onerror = () => {
      clearTimeout(timeout);
      reject(new Error(`RPC ${method} socket error`));
    };
  });
}

async function readLedger(): Promise<LedgerStatus | null> {
  try {
    return (await callAgent("getLedgerStatus")) as LedgerStatus;
  } catch {
    return null;
  }
}

describe("tool rollback under rapid churn", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("recovers a long tool loop across repeated evictions without deep rollback", async () => {
    await server.start();

    await sendChatMessage("seed everything in order");

    // Rapid churn while the turn runs (each cycle ~ kill + boot, a few seconds).
    for (let i = 0; i < 4; i++) {
      await sleep(2500);
      console.log(`[tool-rollback] churn cycle ${i + 1}`);
      await server.restart();
    }

    // Settle: let recovery drive the loop to completion.
    let status: LedgerStatus | null = null;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await sleep(2500);
      status = await readLedger();
      if (status) {
        console.log(
          `[tool-rollback] poll: maxIndex=${status.maxIndex} unique=${status.uniqueIndices} total=${status.totalExecutions} recoveries=${status.recoveryCount} fibers=${status.hasFiberRows}`
        );
        if (status.maxIndex >= TOTAL_STEPS && !status.hasFiberRows) break;
      }
    }

    expect(status).not.toBeNull();
    const final = status as LedgerStatus;
    const reRuns = final.totalExecutions - final.uniqueIndices;
    const summary = {
      at: new Date().toISOString(),
      unique: final.uniqueIndices,
      totalSteps: TOTAL_STEPS,
      total: final.totalExecutions,
      reRuns,
      evictions: final.recoveryCount,
      duplicates: final.duplicates,
      assistantMessages: final.assistantMessages,
      verdict:
        final.uniqueIndices < TOTAL_STEPS
          ? "INCOMPLETE"
          : reRuns <= final.recoveryCount + 1
            ? "BOUNDED"
            : "DEEP_ROLLBACK"
    };
    console.log(`[tool-rollback] FINAL: ${JSON.stringify(summary)}`);
    try {
      fs.appendFileSync(
        "/tmp/tool-rollback.log",
        `${JSON.stringify(summary)}\n`
      );
    } catch {
      // best-effort
    }

    // Forward progress: every step eventually ran (recovery is not abandoning).
    expect(final.uniqueIndices).toBe(TOTAL_STEPS);
    // Rollback-depth bound: recovery should re-run AT MOST the single in-flight
    // step per eviction. If reRuns greatly exceeds the eviction count, recovery
    // is rolling back past already-completed steps (a framework gap).
    expect(reRuns).toBeLessThanOrEqual(final.recoveryCount + 1);
  });
});
