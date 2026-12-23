/**
 * Vitest global setup/teardown: boot the dev server once for the whole E2E run.
 */
import { startDevServer, stopDevServer } from "./harness";

export async function setup() {
  await startDevServer();
}

export async function teardown() {
  await stopDevServer();
}
