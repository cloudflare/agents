/**
 * Runs a fixture Worker (`packages/<name>/fixtures/<fixture>`,
 * `nightly/fixtures/<fixture>`) under `cf dev` for the e2e suites: start it,
 * SIGKILL it, start it again on the same state.
 *
 * `cf dev` has no `--config`: it runs the `cloudflare.config.ts` of the folder
 * it is started in, and only when that folder's own package.json declares
 * Wrangler. That is why each fixture Worker is a workspace package.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./harden-sockets";

export type CfDevOptions = {
  /** The fixture's folder, which holds its `cloudflare.config.ts`. */
  fixtureDir: string;
  /**
   * Without one, `start()` takes a free port. Give one only when something has
   * to know it before the server starts.
   */
  port?: number;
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
  /** `http://127.0.0.1:<port>`. Without a given port, known once started. */
  readonly url: string;
  /**
   * Start the server and wait until it answers. Throws when another process
   * has the port.
   */
  start(): Promise<void>;
  /** SIGKILL the server and everything it spawned. Does nothing when it is not running. */
  kill(): Promise<void>;
  /** `kill()`, then `start()` on the same state, as after a Durable Object's eviction. */
  restart(): Promise<void>;
  /**
   * `kill()`, kill the same fixture's server if an aborted earlier run left it
   * on the port, and delete the state. For `beforeEach` and `afterEach`.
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
 * A Playwright `webServer` that runs a fixture. Its command first runs
 * `free-fixture-port.ts`. That can't be done in `globalSetup`, because
 * Playwright starts the web server before it.
 *
 * It waits for the line cf prints once the Worker serves. The port opens
 * earlier, while a remote binding is still connecting. Don't add a `url` or
 * `port`: Playwright then looks for a server there before it runs the command,
 * and stops (or uses that server) when one answers.
 */
export function cfDevWebServer(options: {
  fixtureDir: string;
  port: number;
  mode?: string;
}): { command: string; cwd: string; wait: { stdout: RegExp } } {
  const { fixtureDir, port } = options;
  const freePortScript = path.join(import.meta.dirname, "free-fixture-port.ts");
  return {
    command: `node --import tsx "${freePortScript}" ${port} && exec "${cfBin(fixtureDir)}" ${cfDevArgs(options).join(" ")}`,
    cwd: fixtureDir,
    wait: { stdout: /Ready on http/ }
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The lines a command prints; none when it fails or isn't installed. */
function lines(command: string, args: string[]): string[] {
  const { stdout } = spawnSync(command, args, { encoding: "utf8" });
  return (stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

const processGroup = (pid: number) =>
  Number(lines("ps", ["-o", "pgid=", "-p", String(pid)])[0]);

/**
 * SIGKILL a server of `fixtureDir` that an aborted earlier run left on `port`:
 * a listener that runs in that folder, with its process group (wrangler would
 * respawn a workerd killed alone). Any other process keeps the port, and
 * `start()` then fails. Only listeners: `lsof -ti tcp:<port>` also lists
 * clients, which includes this vitest worker once a test has fetched from the
 * port, and killing that makes vitest report "Worker exited unexpectedly"
 * after every test passed.
 */
function killStaleServer(port: number, fixtureDir: string): boolean {
  let killed = false;
  const cwd = `n${fs.realpathSync(fixtureDir)}`;
  for (const line of lines("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"])) {
    const pid = Number(line);
    if (!lines("lsof", ["-a", "-p", line, "-d", "cwd", "-Fn"]).includes(cwd)) {
      continue;
    }
    const group = processGroup(pid);
    try {
      // A server started by hand can share this process's group.
      process.kill(
        group && group !== processGroup(process.pid) ? -group : pid,
        "SIGKILL"
      );
      killed = true;
      console.log(`[setup] Killed stale process ${pid} on port ${port}`);
    } catch {
      // Already dead.
    }
  }
  return killed;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function portFree(port: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (!(await portInUse(port))) return;
    await sleep(100);
  }
  throw new Error(`Port ${port} did not free within 15s`);
}

/** The other process's answers would pass for the fixture's. */
async function refuseUsedPort(port: number, fixtureDir: string) {
  if (await portInUse(port)) {
    throw new Error(
      `Port ${port} is in use by another process, so cf dev can't start in ${fixtureDir}`
    );
  }
}

/** Kill a stale server of `fixtureDir` on `port`; throw when another process has it. */
export async function freeFixturePort(
  fixtureDir: string,
  port: number
): Promise<void> {
  if (killStaleServer(port, fixtureDir)) await portFree(port);
  await refuseUsedPort(port, fixtureDir);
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
    if (!child.pid) {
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

    const exited = child.exitCode !== null || child.signalCode !== null;
    if (!exited) {
      // Clear the fallback timer once the child exits: an uncleared timer keeps
      // the vitest worker's event loop alive and can push teardown past the
      // pool's termination window.
      const fallback = setTimeout(resolve, 3000);
      child.once("exit", () => {
        clearTimeout(fallback);
        resolve();
      });
    }
    // Also when cf itself has exited: wrangler or workerd can outlive it in
    // the group.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // No process left in the group.
    }
    if (exited) resolve();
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
  const { fixtureDir, quiet } = options;
  let port = options.port;
  let child: ChildProcess | undefined;
  let stdout = "";

  // Not `localhost`: with `--ip 0.0.0.0` nothing listens on ::1, and
  // harden-sockets.ts turns off the fallback from ::1 to 127.0.0.1.
  const url = () => {
    if (port === undefined) throw new Error("cf dev has not started yet");
    return `http://127.0.0.1:${port}`;
  };
  const persistDir = () =>
    options.persistDir ?? path.join(fixtureDir, `.wrangler-e2e-${port}`);

  async function start(): Promise<void> {
    if (child) throw new Error(`cf dev already runs on port ${port}`);
    port ??= await freePort();
    await refuseUsedPort(port, fixtureDir);
    const started = spawnCfDev(
      fixtureDir,
      cfDevArgs({ ...options, port, persistDir: persistDir() })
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

    let failure = "did not answer within 60s";
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await answers(`${url()}/`)) return;
      if (started.exitCode !== null || started.signalCode !== null) {
        failure = `exited with ${started.exitCode ?? started.signalCode}`;
        break;
      }
      await sleep(1000);
    }
    // Report why it didn't start, also when the port doesn't free.
    await kill().catch(() => {});
    throw new Error(`cf dev in ${fixtureDir} ${failure}:\n${tail}`);
  }

  async function kill(): Promise<void> {
    if (!child) return;
    const running = child;
    child = undefined;
    await killProcessGroup(running);
    if (port !== undefined) await portFree(port);
  }

  async function restart(): Promise<void> {
    console.log(`[cf dev:${port}] SIGKILL and restart`);
    await kill();
    await start();
  }

  async function clean(): Promise<void> {
    try {
      await kill();
    } finally {
      if (port !== undefined) {
        if (killStaleServer(port, fixtureDir)) await portFree(port);
        fs.rmSync(persistDir(), { recursive: true, force: true });
      }
    }
  }

  return {
    get url() {
      return url();
    },
    start,
    kill,
    restart,
    clean,
    stdout: () => stdout
  };
}
