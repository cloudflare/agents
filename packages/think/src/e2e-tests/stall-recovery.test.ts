/**
 * E2E: a stream-stall watchdog abort routes into bounded recovery instead of a
 * terminal error (#1626).
 *
 * The agent's model streams a little text on its FIRST inference then hangs
 * forever (a parked provider/transport). With `chatStreamStallTimeoutMs` armed
 * and chatRecovery on, the inactivity watchdog aborts that attempt and routes
 * it into bounded recovery; the framework's real alarm fires the scheduled
 * continuation, whose (non-stalling) inference completes the turn. No process
 * kill is involved — a stall is an in-isolate hang.
 *
 * Asserts the turn RECOVERS (a completed assistant message containing the
 * continuation's output appears, no orphaned fiber rows), rather than ending in
 * a terminal stream error.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18798
});

const AGENT_SLUG = "think-stall-recovery-e2-e-agent";
const AGENT_NAME = "stall-recovery-e2e";

type StallStatus = {
  assistantMessages: number;
  finalText: string;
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
      // Don't wait for done — the first attempt stalls; return once sent.
      setTimeout(() => {
        clearTimeout(timeout);
        ws.close();
        resolve();
      }, 1500);
    };
    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });
}

async function callAgent(method: string): Promise<unknown> {
  const url = `${server.url}/agents/${AGENT_SLUG}/${AGENT_NAME}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC ${method} timed out`));
    }, 10000);
    ws.onopen = () =>
      ws.send(JSON.stringify({ type: "rpc", id, method, args: [] }));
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

async function readStatus(): Promise<StallStatus | null> {
  try {
    return (await callAgent("getStallStatus")) as StallStatus;
  } catch {
    return null;
  }
}

describe("stream-stall watchdog routes into bounded recovery", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("recovers a stalled turn via the scheduled continuation instead of failing terminally (#1626)", async () => {
    await server.start();

    await sendChatMessage("stall then recover");

    // Wait for: watchdog (~2s) → schedule continue → real alarm fires →
    // continuation streams the rest → turn completes with no orphaned fibers.
    let status: StallStatus | null = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await sleep(2500);
      status = await readStatus();
      if (status) {
        console.log(`[stall-recovery] poll: ${JSON.stringify(status)}`);
        if (status.finalText.includes("RECOVERED") && !status.hasFiberRows) {
          break;
        }
      }
    }

    expect(status).not.toBeNull();
    const final = status as StallStatus;
    console.log(`[stall-recovery] FINAL: ${JSON.stringify(final)}`);

    // The turn recovered: the continuation's output landed in a completed
    // assistant message (rather than a terminal stream error), and no orphaned
    // fiber rows remain.
    expect(final.assistantMessages).toBeGreaterThanOrEqual(1);
    expect(final.finalText).toContain("RECOVERED");
    expect(final.hasFiberRows).toBe(false);
  }, 120_000);
});
