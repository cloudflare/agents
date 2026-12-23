// Global setups for the two harness suites: each deploys its own harness's
// Worker (`fixtures/harness-<kind>`) under a unique name and deletes it
// afterwards.

import type { TestProject } from "vitest/node";
import { deploy, fixture, remove, workerName } from "../shared/deploy";

declare module "vitest" {
  export interface ProvidedContext {
    probeName: string;
  }
}

export type Kind = "pi" | "opencode";

export function deployHarness(
  kind: Kind,
  name: string,
  key: string,
  build: string
) {
  return deploy({
    dir: fixture(`harness-${kind}`),
    name,
    key,
    build,
    resetBusyObjects: true
  });
}

export async function setup(project: TestProject, kind: Kind) {
  const name = workerName(kind);
  const key = crypto.randomUUID();
  try {
    project.provide("probeUrl", await deployHarness(kind, name, key, "first"));
    project.provide("probeKey", key);
    project.provide("probeName", name);
  } catch (e) {
    try {
      remove(name, fixture(`harness-${kind}`));
    } catch {
      // never deployed
    }
    throw e;
  }
  return () => remove(name, fixture(`harness-${kind}`));
}
