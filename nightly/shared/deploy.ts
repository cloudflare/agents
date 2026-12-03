// Deploying and deleting the suites' probe Workers with wrangler.

import { execFileSync } from "node:child_process";
import path from "node:path";

/** This workspace's wrangler, also for a build outside it (the release). */
const WRANGLER = path.join(
  import.meta.dirname,
  "..",
  "node_modules",
  ".bin",
  "wrangler"
);

declare module "vitest" {
  export interface ProvidedContext {
    probeUrl: string;
    probeKey: string;
  }
}

/**
 * A suite's Worker name: `nightly-<suite>-<NIGHTLY_RUN>` in CI, where the
 * workflow sets `NIGHTLY_RUN` per job and deletes every Worker ending in it
 * when the job ends; `nightly-<suite>-<time>` elsewhere.
 */
export function workerName(suite: string): string {
  return `nightly-${suite}-${process.env.NIGHTLY_RUN ?? Date.now().toString(36)}`;
}

export function wrangler(args: string[], cwd: string): string {
  try {
    return execFileSync(WRANGLER, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" }
    });
  } catch (e) {
    // Keep the error short: wrangler's output repeats every bundling warning.
    const { stderr } = e as { stderr?: string };
    const tail = (stderr ?? String(e)).slice(-1500);
    throw new Error(`wrangler ${args[0]} failed:\n${tail}`);
  }
}

/**
 * Deploy `config` (from `cwd`) as `name`. The Worker answers only requests
 * that carry `key`, and `/ready` answers `ready:<build>`. The version id
 * this deploy made is printed once that build answers.
 */
export async function deploy(opts: {
  config: string;
  cwd: string;
  name: string;
  key: string;
  build: string;
}): Promise<string> {
  const out = wrangler(
    [
      "deploy",
      "--config",
      opts.config,
      "--name",
      opts.name,
      "--var",
      `PROBE_KEY:${opts.key}`,
      "--var",
      `BUILD:${opts.build}`
    ],
    opts.cwd
  );
  const url = out.match(/https:\/\/[^\s]+\.workers\.dev/)?.[0];
  if (!url) {
    throw new Error(
      `no workers.dev URL in the deploy output:\n${out.slice(-1500)}`
    );
  }
  const version = out.match(/Current Version ID:\s*([0-9a-f-]{36})/)?.[1];
  try {
    await waitLive(url, opts.key, opts.build);
  } catch (error) {
    throw new Error(
      `${String(error)} (this deploy made version ${version ?? "unknown"})`,
      { cause: error }
    );
  }
  // The version this deploy made, said once its build answers ten times in
  // a row: what follows is measured on it unless another deploy comes in.
  // Written to stdout itself: vitest does not print a passing file's
  // `console.log`, and the upgrade suite deploys inside one.
  process.stdout.write(
    `${opts.name}: build "${opts.build}" answers; this deploy made version ${version ?? "unknown"}\n`
  );
  return url;
}

export function remove(name: string, cwd: string) {
  wrangler(["delete", "--name", name, "--force"], cwd);
}

/**
 * A new workers.dev name, or a new version, answers on some requests before
 * others: wait for ten answers in a row from `build`.
 */
async function waitLive(url: string, key: string, build: string) {
  let inARow = 0;
  for (let i = 0; i < 180 && inARow < 10; i++) {
    try {
      const res = await fetch(`${url}/ready?key=${key}`);
      inARow = (await res.text()) === `ready:${build}` ? inARow + 1 : 0;
    } catch {
      inARow = 0;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (inARow < 10) throw new Error(`${url} did not serve ${build}`);
}
