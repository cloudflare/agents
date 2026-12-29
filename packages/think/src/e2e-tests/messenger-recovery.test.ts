/**
 * E2E test: Think messenger reply recovery after process eviction.
 *
 * A messenger reply (one delivery run) interrupted by a SIGKILL is recovered
 * by its next attempt after the DO restarts, by the stage it recorded:
 *  - no stage ("accepted") recovers in "answer" mode (the reply re-runs and
 *    the model answer is posted to the thread)
 *  - "streaming" recovers in "apologize" mode (an interrupted message is
 *    posted)
 *
 * The reply is started for real (it records the target stage and parks),
 * then killed mid-flight. Recovery posts through an in-memory fake `chat`
 * adapter that records into agent SQL.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import path from "node:path";
import { cfDevServer, sleep } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18812
});

const AGENT_SLUG = "think-messenger-recovery-e2-e-agent";
const INTERRUPTED_TEXT = "Reply interrupted, please retry.";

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

async function startAndInterruptReply(
  agent: string,
  mode: "answer" | "apologize"
): Promise<void> {
  await callAgent(agent, "startReplyFiber", [mode]);
  // Confirm the reply fiber is in-flight (run row exists) before killing.
  await pollUntil(
    "messenger reply fiber in-flight",
    () => callAgent(agent, "hasFiberRows") as Promise<boolean>,
    (has) => has === true,
    { attempts: 20, delayMs: 250 }
  );
}

describe("Think messenger reply recovery e2e", () => {
  beforeEach(() => server.clean());

  afterEach(() => server.clean());

  it("posts an interrupted apology when a mid-stream reply fiber is recovered", async () => {
    const agent = "messenger-apologize";

    await server.start();

    await startAndInterruptReply(agent, "apologize");

    await server.restart();

    const posts = await pollUntil(
      "messenger posts (apologize)",
      () => callAgent(agent, "getPostedMessages") as Promise<string[]>,
      (entries) => entries.some((entry) => entry.includes(INTERRUPTED_TEXT)),
      { attempts: 40, delayMs: 500 }
    );
    expect(posts.some((entry) => entry.includes(INTERRUPTED_TEXT))).toBe(true);

    // The orphaned reply fiber row is cleaned up once recovery resolves it.
    const cleared = await pollUntil(
      "messenger fiber cleanup (apologize)",
      () => callAgent(agent, "hasFiberRows") as Promise<boolean>,
      (has) => has === false,
      { attempts: 40, delayMs: 500 }
    );
    expect(cleared).toBe(false);
  });

  it("recovers an accepted-stage fiber in answer mode and re-drives the reply delivery", async () => {
    const agent = "messenger-answer";

    await server.start();

    await startAndInterruptReply(agent, "answer");

    await server.restart();

    // Answer mode re-runs the reply: recovery resumes the model turn and drives
    // delivery to the thread, posting to the (in-memory) adapter.
    //
    // NOTE: a successful streamed answer is delivered via the chat SDK Thread's
    // streaming-edit path. The minimal in-memory fake adapter here records posts
    // but does not fully implement that streaming-edit surface, so the final
    // rendered answer text is not asserted (deferred — would need a complete
    // adapter or a real transport). What this proves end-to-end is that the
    // interrupted reply fiber is detected on restart, recovered in ANSWER mode
    // (not apologize), and re-drives the reply delivery — i.e. the
    // `_handleInternalFiberRecovery` → messenger `handleFiberRecovery` → thread
    // revival → delivery path runs.
    const posts = await pollUntil(
      "messenger posts (answer)",
      () => callAgent(agent, "getPostedMessages") as Promise<string[]>,
      (entries) => entries.length > 0,
      { attempts: 60, delayMs: 1000 }
    );
    expect(posts.length).toBeGreaterThan(0);
    // Answer mode does NOT short-circuit to the streaming-interrupt apology.
    expect(posts.some((entry) => entry.includes(INTERRUPTED_TEXT))).toBe(false);

    const cleared = await pollUntil(
      "messenger fiber cleanup (answer)",
      () => callAgent(agent, "hasFiberRows") as Promise<boolean>,
      (has) => has === false,
      { attempts: 40, delayMs: 500 }
    );
    expect(cleared).toBe(false);
  });
});
