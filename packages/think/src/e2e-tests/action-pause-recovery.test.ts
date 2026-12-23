/**
 * E2E test: durable-pause action approval survives a deploy and resumes with no
 * live connection (actions RFC Step 5).
 *
 * Drives the full path inside a real `cf dev` runtime:
 *  1. a chat turn calls a `kind: "durable-pause"` action, which parks a row in
 *     a decision run and ends the turn
 *  2. a real SIGKILL + restart proves the pending row + its approval descriptor
 *     survive the deploy (rebuilt from the durable store on cold start)
 *  3. `approveExecution` with NO open socket runs the action exactly once and
 *     the connection-independent continuation drives the model to completion
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18814
});

const AGENT_SLUG = "think-action-pause-recovery-e2-e-agent";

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

describe("Think durable-pause action recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("parks across a deploy and resumes on approve with no open connection", async () => {
    const agent = "action-pause-deploy";

    await server.start();

    // 1. A chat turn calls the durable-pause action, which parks and ends.
    const turn = (await callAgent(agent, "startActionPauseTurn", [
      "please deploy"
    ])) as { done: boolean };
    expect(turn.done).toBe(true);

    // The pending row exists and the action has NOT executed yet.
    const pendingBefore = (await callAgent(agent, "pendingCount")) as number;
    expect(pendingBefore).toBe(1);
    expect((await callAgent(agent, "getExecCount")) as number).toBe(0);

    // The approval descriptor is present before the restart.
    const descriptorJson = (await callAgent(agent, "firstPendingJson")) as
      | string
      | null;
    expect(descriptorJson).toBeTruthy();
    const parsed = JSON.parse(descriptorJson as string) as {
      executionId: string;
      source: string;
      descriptor: Record<string, unknown>;
    };
    expect(parsed.source).toBe("action");
    expect(parsed.executionId.startsWith("actpause_")).toBe(true);
    expect(parsed.descriptor).toMatchObject({
      action: "pauseAction",
      kind: "durable-pause",
      summary: "Deploy the thing",
      risk: "high",
      permissions: ["deploy:run"]
    });

    // 2. Real deploy churn: SIGKILL + restart with the same persist dir.
    await server.restart();

    // The pending row + descriptor survived the deploy (rebuilt from the store).
    const survived = (await callAgent(agent, "firstPendingJson")) as
      | string
      | null;
    expect(survived).toBeTruthy();
    const survivedParsed = JSON.parse(survived as string) as {
      executionId: string;
    };
    expect(survivedParsed.executionId).toBe(parsed.executionId);
    expect((await callAgent(agent, "getExecCount")) as number).toBe(0);

    // 3. Approve with NO open connection → runs the action once and the
    //    connection-independent continuation drives the model to completion.
    const approved = (await callAgent(agent, "approveFirstPending")) as {
      executionId: string | null;
      result: string;
    };
    expect(approved.executionId).toBe(parsed.executionId);
    expect(approved.result).toContain("deployed: deploy me");

    // The action executed exactly once and the pending row is cleared.
    expect((await callAgent(agent, "getExecCount")) as number).toBe(1);

    const finalText = await pollUntil(
      "final assistant text",
      () => callAgent(agent, "getFinalText") as Promise<string>,
      (text) => text.includes("approved and acknowledged"),
      { attempts: 30, delayMs: 1000 }
    );
    expect(finalText).toContain("approved and acknowledged");

    const pendingAfter = (await callAgent(agent, "pendingCount")) as number;
    expect(pendingAfter).toBe(0);
  });
});
