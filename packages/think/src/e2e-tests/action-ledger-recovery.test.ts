/**
 * E2E test: a crash-left `pending` action ledger row is reclaimed and re-run by
 * a later invocation across a real deploy (actions RFC pending-retry lease).
 *
 * Drives the full path inside a real `cf dev` runtime:
 *  1. seed the crash artifact — a stale `pending` `cf_think_action_ledger` row
 *     for an explicit-key action (exactly what a crashed mid-execute leaves)
 *  2. a real SIGKILL + restart proves the durable row survives the deploy
 *  3. a fresh chat turn calls the same action, finds the now-stale pending row,
 *     reclaims it (lease expired), and runs the side effect to completion
 *     exactly once — never stuck behind a permanent `ActionPendingError`
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18815
});

const AGENT_SLUG = "think-action-ledger-recovery-e2-e-agent";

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

type LedgerRow = { key: string; status: string; updated_at: number };

describe("Think action ledger pending-retry recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("reclaims a crash-left pending ledger row after a restart", async () => {
    const agent = "action-ledger-deploy";
    const ledgerKey = "action:slowAction:ledger-recovery-key";

    await server.start();

    // 1. Seed the crash artifact: a stale `pending` ledger row for the
    //    explicit-key action, and confirm the side effect has not run.
    await callAgent(agent, "seedStalePendingRow");
    const seeded = (await callAgent(agent, "listLedgerRows")) as LedgerRow[];
    expect(seeded).toMatchObject([{ key: ledgerKey, status: "pending" }]);
    expect((await callAgent(agent, "getExecCount")) as number).toBe(0);

    // 2. Real deploy churn: SIGKILL + restart with the same persist dir. The
    //    pending row survives (rebuilt from the durable store on cold start).
    await server.restart();

    const survived = (await callAgent(agent, "listLedgerRows")) as LedgerRow[];
    expect(survived).toMatchObject([{ key: ledgerKey, status: "pending" }]);
    expect((await callAgent(agent, "getExecCount")) as number).toBe(0);

    // 3. A fresh turn calls the same action. It finds the now-stale pending
    //    row, reclaims the lease, runs the side effect, and settles.
    const turn = (await callAgent(agent, "runLedgerActionTurn", [
      "do the ledger work"
    ])) as { done: boolean };
    expect(turn.done).toBe(true);

    // The side effect ran exactly once and the row is now settled — no
    // permanent ActionPendingError block.
    expect((await callAgent(agent, "getExecCount")) as number).toBe(1);
    const settled = (await callAgent(agent, "listLedgerRows")) as LedgerRow[];
    expect(settled).toMatchObject([{ key: ledgerKey, status: "settled" }]);

    const finalText = await pollUntil(
      "final assistant text",
      () => callAgent(agent, "getFinalText") as Promise<string>,
      (text) => text.includes("ledger action acknowledged"),
      { attempts: 20, delayMs: 1000 }
    );
    expect(finalText).toContain("ledger action acknowledged");
  });
});
