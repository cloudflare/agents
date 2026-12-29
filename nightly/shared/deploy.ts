// Deploying and deleting the suites' probe Workers with cf.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

/** The folder of a fixture Worker (`nightly/fixtures/<name>`). */
export const fixture = (name: string) =>
  path.join(import.meta.dirname, "..", "fixtures", name);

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

/** Run the `cf` that the Worker in `dir` declares, and return what it printed. */
function cf(args: string[], dir: string, env: Record<string, string> = {}) {
  const bin = path.join(dir, "node_modules", ".bin", "cf");
  const run = spawnSync(bin, args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1", ...env }
  });
  // cf reports a deploy (the URL, the version) on stderr.
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  if (run.status !== 0) {
    // Keep the error short: the output repeats every bundling warning.
    const tail = (output || String(run.error)).slice(-1500);
    throw new Error(`cf ${args[0]} failed:\n${tail}`);
  }
  return output;
}

/**
 * Deploy the Worker in `dir` as `name`. The Worker answers only requests
 * that carry `key`, and `/ready` answers `ready:<build>`. The version id
 * this deploy made is printed once that build answers.
 */
export async function deploy(opts: DeployOptions): Promise<string> {
  try {
    return await deployOnce(opts);
  } catch (error) {
    annotateFailedDeploy(opts.name, error);
    throw error;
  }
}

/**
 * Put a failed deploy in the job's annotations. Most suites deploy in
 * vitest's global setup, and vitest annotates failed tests only, so the reason
 * would be in the job log alone. Gardener's `nightly-fix` task reads
 * annotations and cannot read logs.
 */
function annotateFailedDeploy(name: string, error: unknown) {
  if (!process.env.GITHUB_ACTIONS) return;
  const message = stripVTControlCharacters(String(error))
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  process.stdout.write(`::error title=Deploying ${name} failed::${message}\n`);
}

type DeployOptions = {
  dir: string;
  name: string;
  key: string;
  build: string;
  /**
   * Reset a busy object at once when a deploy changes its code. By default it
   * keeps the old code until it is idle, for up to 300 s.
   */
  resetBusyObjects?: boolean;
  /**
   * URL prefixes of the Worker's agents (`/agents/<class>/`). The deploy
   * then also waits until new objects under each accept sockets: a new
   * Worker has answered `/ready` and still failed the suite's first
   * requests to its objects.
   */
  sockets?: string[];
};

async function deployOnce(opts: DeployOptions): Promise<string> {
  const out = await retried(opts.name, () =>
    cf(
      [
        "deploy",
        ...(opts.resetBusyObjects
          ? ["--durable-objects-code-update-mode", "immediate"]
          : [])
      ],
      opts.dir,
      { PROBE_NAME: opts.name, PROBE_KEY: opts.key, PROBE_BUILD: opts.build }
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
    if (opts.sockets) await waitSockets(url, opts.sockets, opts.key);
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
  /\b10007\b|Worker does not exist|\b50[0-4]\b|\b52\d\b|internal error|fetch failed|timed out|ECONNRESET/i;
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

export function remove(name: string, dir: string) {
  cf(["workers", "delete", name, "--force"], dir);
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
 * Wait until new Durable Objects accept sockets, as the suite's first tests
 * will ask them to: in each round, four sockets at once to four objects
 * that did not exist, under every prefix in `sockets`; three clean rounds
 * in a row. A Worker's first requests to new objects have failed with the
 * platform's "internal error" and with refused sockets after `/ready` had
 * answered. A failed open says what a plain request to that URL answers.
 */
async function waitSockets(url: string, sockets: string[], key: string) {
  const ROUNDS = 3;
  const AT_ONCE = 4;
  const open = (target: string) =>
    new Promise<boolean>((resolve) => {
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
  // New names on every call: a second deploy of the same Worker (the
  // upgrade) must not ask the objects the first one made.
  const stamp = Date.now().toString(36);
  let inARow = 0;
  let last = "";
  for (let round = 0; round < 60 && inARow < ROUNDS; round++) {
    const targets = sockets.flatMap((prefix) =>
      Array.from(
        { length: AT_ONCE },
        (_, n) =>
          `${url.replace(/^http/, "ws")}${prefix}ready-${stamp}-${round}-${n}?key=${encodeURIComponent(key)}`
      )
    );
    const opened = await Promise.all(targets.map(open));
    const failed = targets.filter((_, n) => !opened[n]);
    if (failed.length === 0) {
      inARow++;
      continue;
    }
    inARow = 0;
    try {
      const res = await fetch(failed[0].replace(/^ws/, "http"));
      last = `a plain request answers ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 200)}`;
    } catch (error) {
      last = `a plain request fails too: ${error instanceof Error ? error.message : String(error)}`;
    }
    process.stdout.write(
      `${url}: ${failed.length} of ${targets.length} sockets to new objects did not open (${new URL(failed[0]).pathname}); ${last}\n`
    );
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (inARow < ROUNDS) {
    throw new Error(`${url} did not accept sockets to new objects; ${last}`);
  }
}
