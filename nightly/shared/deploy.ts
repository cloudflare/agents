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
  /**
   * A path of the Worker that accepts a WebSocket (an agent's URL). The
   * deploy then also waits until a socket opens there: a new Worker has
   * answered `/ready` and still refused the suite's first socket.
   */
  socket?: string;
}): Promise<string> {
  const out = await retried(opts.name, () =>
    wrangler(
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
    )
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
    if (opts.socket) await waitSocket(url, opts.socket, opts.key);
  } catch (error) {
    throw new Error(
      `${String(error)} (this deploy made version ${version ?? "unknown"})`,
      { cause: error }
    );
  }
  // The version this deploy made, said once its build answers twenty times in
  // a row: what follows is measured on it unless another deploy comes in.
  // Written to stdout itself: vitest does not print a passing file's
  // `console.log`, and the upgrade suite deploys inside one.
  process.stdout.write(
    `${opts.name}: build "${opts.build}" answers; this deploy made version ${version ?? "unknown"}\n`
  );
  return url;
}

/**
 * What the platform answers when it refuses a deploy for a moment: the
 * script it has just created "does not exist" (10007), or a 5xx. Anything
 * else (a build error, a bad config) fails at once.
 */
const REFUSED =
  /\b10007\b|does not exist|\b50[0-4]\b|\b52\d\b|internal error|fetch failed|timed out|ECONNRESET/i;
const DEPLOY_ATTEMPTS = 3;

/** Run a deploy, again when the platform refused it (never a build error). */
export async function retried(
  name: string,
  run: () => string,
  pause = 5000
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      if (attempt === DEPLOY_ATTEMPTS || !REFUSED.test(said)) throw error;
      process.stdout.write(
        `${name}: deploy ${attempt} of ${DEPLOY_ATTEMPTS} was refused, trying again: ${said.replace(/\s+/g, " ").slice(-300)}\n`
      );
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

export function remove(name: string, cwd: string) {
  wrangler(["delete", "--name", name, "--force"], cwd);
}

/**
 * A new workers.dev name, or a new version, answers on some requests before
 * others: some of the platform's machines know it before the rest, and for
 * a while the others answer 404 for the whole host. A connection that is
 * kept open keeps asking the same machine, so every request here opens its
 * own (`connection: close`): wait for twenty answers in a row from `build`.
 */
async function waitLive(url: string, key: string, build: string) {
  const WANTED = 20;
  let inARow = 0;
  for (let i = 0; i < 360 && inARow < WANTED; i++) {
    try {
      const res = await fetch(`${url}/ready?key=${key}`, {
        headers: { connection: "close" }
      });
      inARow = (await res.text()) === `ready:${build}` ? inARow + 1 : 0;
    } catch {
      inARow = 0;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (inARow < WANTED) throw new Error(`${url} did not serve ${build}`);
}

/**
 * Wait until a WebSocket opens at `socket` five times in a row, as the suite's
 * first tab will open one. A failed open says what a plain request to the
 * same URL answers, so a Worker that never accepts one names its reason.
 */
async function waitSocket(url: string, socket: string, key: string) {
  const target = `${url.replace(/^http/, "ws")}${socket}${socket.includes("?") ? "&" : "?"}key=${encodeURIComponent(key)}`;
  const SOCKETS = 5;
  let inARow = 0;
  let last = "";
  for (let i = 0; i < 120 && inARow < SOCKETS; i++) {
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(target);
      // An open that neither succeeds nor fails counts as a failed one.
      const giveUp = setTimeout(() => {
        ws.close();
        resolve(false);
      }, 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(giveUp);
        ws.close();
        resolve(true);
      });
      ws.addEventListener("error", () => {
        clearTimeout(giveUp);
        resolve(false);
      });
    });
    if (opened) {
      inARow++;
      continue;
    }
    inARow = 0;
    try {
      const res = await fetch(target.replace(/^ws/, "http"));
      last = `a plain request answers ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 200)}`;
    } catch (error) {
      last = `a plain request fails too: ${error instanceof Error ? error.message : String(error)}`;
    }
    process.stdout.write(
      `${url}: a socket at ${socket} did not open; ${last}\n`
    );
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (inARow < SOCKETS) {
    throw new Error(`${url} did not accept a socket at ${socket}; ${last}`);
  }
}
