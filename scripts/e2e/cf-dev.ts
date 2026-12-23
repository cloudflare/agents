/**
 * Runs a fixture Worker (`packages/<name>/fixtures/<fixture>`,
 * `nightly/fixtures/<fixture>`) under `cf dev` for the e2e suites: start it,
 * SIGKILL it, start it again on the same state.
 *
 * `cf dev` has no `--config`: it runs the `cloudflare.config.ts` of the folder
 * it is started in, and only when that folder's own package.json declares
 * Wrangler. That is why each fixture Worker is a workspace package.
 */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "./harden-sockets";

export type CfDevOptions = {
  /** The fixture's folder, which holds its `cloudflare.config.ts`. */
  fixtureDir: string;
  port: number;
  /**
   * Where the Worker's state is kept. It survives `kill()` and `restart()`.
   * Defaults to a folder in the fixture, named after the port.
   */
  persistDir?: string;
  /** `ctx.mode` in the fixture's `cloudflare.config.ts`. */
  mode?: string;
  /** More `wrangler dev` flags. */
  args?: string[];
  /** Don't print the server's output. A failed start still reports its end. */
  quiet?: boolean;
};

export type CfDevServer = {
  /** `http://127.0.0.1:<port>` */
  readonly url: string;
  /** Start the server and wait until it answers. */
  start(): Promise<void>;
  /** SIGKILL the server and everything it spawned. Does nothing when it is not running. */
  kill(): Promise<void>;
  /** `kill()`, then `start()` on the same state, as after a Durable Object's eviction. */
  restart(): Promise<void>;
  /**
   * `kill()`, kill what an aborted earlier run left on the port, and delete the
   * state. For `beforeEach` and `afterEach`.
   */
  clean(): Promise<void>;
  /** What the server has printed to stdout since it was last started. */
  stdout(): string;
};

const cfBin = (fixtureDir: string) =>
  path.join(fixtureDir, "node_modules", ".bin", "cf");

/** The `cf` arguments; everything after `--` goes to `wrangler dev`. */
function cfDevArgs(options: {
  port: number;
  persistDir?: string;
  mode?: string;
  args?: string[];
}): string[] {
  return [
    "dev",
    ...(options.mode ? ["--mode", options.mode] : []),
    "--",
    "--port",
    String(options.port),
    // Any free port: the default one is taken when two servers run at once.
    "--inspector-port",
    "0",
    ...(options.persistDir ? ["--persist-to", options.persistDir] : []),
    ...(options.args ?? [])
  ];
}

/**
 * A Playwright `webServer` that runs a fixture. The command first kills a stale
 * server on the port. That must be part of the command (not `globalSetup`)
 * because Playwright starts the web server before it runs `globalSetup`.
 */
export function cfDevWebServer(options: {
  fixtureDir: string;
  port: number;
  mode?: string;
}): { command: string; cwd: string } {
  const args = cfDevArgs(options).join(" ");
  return {
    command: `lsof -tiTCP:${options.port} -sTCP:LISTEN | xargs kill -9 2>/dev/null; "${cfBin(options.fixtureDir)}" ${args}`,
    cwd: options.fixtureDir
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * SIGKILL whatever listens on `port`: a server left behind by an aborted
 * earlier run. Only the listener: `lsof -ti tcp:<port>` also lists clients,
 * which includes this vitest worker once a test has fetched from the port, and
 * killing that makes vitest report "Worker exited unexpectedly" after every
 * test passed.
 */
export function killProcessOnPort(port: number): void {
  let output = "";
  try {
    output = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN 2>/dev/null || true`)
      .toString()
      .trim();
  } catch {
    // lsof unavailable.
  }
  for (const pid of output.split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid), "SIGKILL");
      console.log(`[setup] Killed stale process ${pid} on port ${port}`);
    } catch {
      // Already dead.
    }
  }
}

function spawnCfDev(fixtureDir: string, args: string[]): ChildProcess {
  const child = spawn(cfBin(fixtureDir), args, {
    cwd: fixtureDir,
    // No stdin pipe: `cf dev` never reads it here, and a live writable pipe is
    // one more surface that can emit an unhandled EPIPE (and crash this forked
    // vitest worker) when the process group is killed.
    stdio: ["ignore", "pipe", "pipe"],
    // A process-group leader, so killProcessGroup() can take down cf, wrangler
    // and every workerd in one signal.
    detached: true,
    env: { ...process.env, NODE_ENV: "test", CF_SEND_TELEMETRY: "false" }
  });

  // A kill-time EPIPE/ECONNRESET on the child or its pipes must never become an
  // uncaught exception: that would take down the whole forked vitest worker and
  // make tinypool report "Worker exited unexpectedly" even though every test
  // passed. These no-op handlers stay attached for the child's lifetime.
  child.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  return child;
}

/**
 * SIGKILL a `cf dev` process and everything it spawned, atomically.
 *
 * The child was spawned with `detached: true`, which makes it the leader of
 * its own process group; killing the group takes down cf, wrangler, esbuild,
 * and every workerd (and Chromium) in one signal.
 *
 * Walking the tree with `pgrep -P` and killing children first does not work:
 * each `pgrep` takes milliseconds, and in that window wrangler, still alive,
 * notices workerd died and respawns it. The respawned workerd is not in the
 * snapshot, survives the walk as an orphan, and keeps the port, so the
 * "restarted" server fails with "Address already in use" and the interrupted
 * turn the test meant to recover simply finishes on the old server instead.
 */
function killProcessGroup(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    // Stop reading the pipes BEFORE killing: a late write would otherwise race
    // the vitest worker's own shutdown and fail a run whose tests all passed.
    // Only the "data" listeners are removed. The no-op "error" handlers must
    // stay attached, or a teardown EPIPE becomes an uncaught exception.
    child.stdout?.removeAllListeners("data");
    child.stderr?.removeAllListeners("data");
    child.stdout?.destroy();
    child.stderr?.destroy();

    // Clear the fallback timer once the child exits: an uncleared timer keeps
    // the vitest worker's event loop alive and can push teardown past the
    // pool's termination window.
    const fallback = setTimeout(resolve, 3000);
    child.once("exit", () => {
      clearTimeout(fallback);
      resolve();
    });
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already dead.
      }
    }
  });
}

async function answers(url: string): Promise<boolean> {
  try {
    const res = await fetch(url);
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

export function cfDevServer(options: CfDevOptions): CfDevServer {
  const { fixtureDir, port, quiet } = options;
  const persistDir =
    options.persistDir ?? path.join(fixtureDir, `.wrangler-e2e-${port}`);
  // Not `localhost`: with `--ip 0.0.0.0` nothing listens on ::1, and
  // harden-sockets.ts turns off the fallback from ::1 to 127.0.0.1.
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  let stdout = "";

  async function start(): Promise<void> {
    if (child) throw new Error(`cf dev already runs on port ${port}`);
    const started = spawnCfDev(
      fixtureDir,
      cfDevArgs({ ...options, persistDir })
    );
    child = started;
    stdout = "";
    let tail = "";
    const relay = (label: string) => (data: Buffer) => {
      const text = data.toString();
      if (label === "") stdout += text;
      tail = (tail + text).slice(-4000);
      if (!quiet && text.trim()) {
        console.log(`[cf dev:${port}${label}] ${text.trim()}`);
      }
    };
    started.stdout?.on("data", relay(""));
    started.stderr?.on("data", relay(":err"));

    for (let attempt = 0; attempt < 60; attempt++) {
      if (await answers(`${url}/`)) return;
      if (started.exitCode !== null) {
        child = undefined;
        throw new Error(
          `cf dev in ${fixtureDir} exited with ${started.exitCode}:\n${tail}`
        );
      }
      await sleep(1000);
    }
    await kill();
    throw new Error(
      `cf dev in ${fixtureDir} did not answer within 60s:\n${tail}`
    );
  }

  async function kill(): Promise<void> {
    if (!child) return;
    const running = child;
    child = undefined;
    await killProcessGroup(running);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await answers(`${url}/`))) return;
      await sleep(500);
    }
    throw new Error(`Port ${port} did not free within 15s`);
  }

  async function restart(): Promise<void> {
    console.log(`[cf dev:${port}] SIGKILL and restart`);
    await kill();
    await start();
  }

  async function clean(): Promise<void> {
    await kill();
    killProcessOnPort(port);
    fs.rmSync(persistDir, { recursive: true, force: true });
  }

  return { url, start, kill, restart, clean, stdout: () => stdout };
}
