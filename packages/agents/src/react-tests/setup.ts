/**
 * Global setup for the React and client tests: runs the fixture Worker
 * (`fixtures/react`) that they connect to over HTTP and WebSocket.
 *
 * In vitest browser mode, globalSetup may be called more than once. A setup
 * that finds a Worker already answering on the port uses that one.
 */
import path from "node:path";
import { cfDevServer } from "../../../../scripts/e2e/cf-dev";

// Must match TEST_WORKER_PORT in vitest.config.ts
const TEST_WORKER_PORT = 18787;

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/react"),
  port: TEST_WORKER_PORT,
  // Bind to all interfaces so the Playwright browser can reach it.
  args: ["--ip", "0.0.0.0", "--log-level", "warn"]
});
let started = false;
let signalHandlersInstalled = false;

async function isWorkerReachable(): Promise<boolean> {
  try {
    await fetch(server.url, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

export async function setup() {
  if (await isWorkerReachable()) {
    console.log(`[setup] Reusing the test worker at ${server.url}`);
    return;
  }

  // The server is in a process group of its own, which Ctrl+C doesn't reach.
  if (!signalHandlersInstalled) {
    signalHandlersInstalled = true;
    const onSignal = () => {
      teardown().finally(() => process.exit(1));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  started = true;
  await server.clean();
  await server.start();
}

export async function teardown() {
  if (!started) return;
  started = false;
  await server.clean();
}
