/**
 * Capture the deployed worker's server-side logs during a churn run.
 *
 * Runs `cf observability tail --worker <name>` and writes every structured
 * `deploy-churn` log line (and any thrown exceptions, e.g. "Durable Object reset
 * because its code was updated") to scripts/runs/tail-<ts>.jsonl. The live tail
 * streams Workers Logs, which cloudflare.config.ts turns on. Run this in a second
 * terminal alongside `npm run churn` to get the server's view of the timeline.
 *
 * Note: live tail can briefly disconnect during a deploy; this script restarts
 * it automatically. For a complete, deploy-correlated picture (with scriptVersion
 * per event) use the Workers Observability MCP server after the run — see
 * README.md.
 *
 * Usage (from examples/deploy-churn):
 *   npm run tail -- --worker agents-deploy-churn
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_DIR = path.resolve(__dirname, "..");
const RUNS_DIR = path.join(__dirname, "runs");

function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env[name.toUpperCase().replace(/-/g, "_")] ?? fallback;
}

const WORKER_NAME = arg("worker", "agents-deploy-churn");

fs.mkdirSync(RUNS_DIR, { recursive: true });
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outPath = path.join(RUNS_DIR, `tail-${runId}.jsonl`);
const out = fs.createWriteStream(outPath, { flags: "a" });

console.log(`Tailing "${WORKER_NAME}" → ${outPath}`);
console.log("Ctrl-C to stop.\n");

let child: ChildProcess | null = null;
let stopping = false;

function write(record: Record<string, unknown>): void {
  out.write(`${JSON.stringify({ capturedAt: Date.now(), ...record })}\n`);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const event = parsed as Record<string, unknown>;

  // Each Workers Logs event is one log line or exception. A log line that is
  // JSON arrives parsed in `source`; a plain-text line arrives as
  // `source: { level, message }`. The `$metadata.message` check is a fallback.
  // Exceptions should carry `$metadata.error`, which no live tail has shown
  // yet.
  const metadata = (event.$metadata ?? {}) as {
    message?: unknown;
    error?: unknown;
  };
  const workers = (event.$workers ?? {}) as {
    scriptVersion?: { id?: string };
  };
  const source = event.source;
  if (
    typeof source === "object" &&
    source !== null &&
    (source as { kind?: unknown }).kind === "deploy-churn"
  ) {
    write({ source: "log", ...(source as Record<string, unknown>) });
  } else if (
    typeof metadata.message === "string" &&
    metadata.message.includes('"kind":"deploy-churn"')
  ) {
    try {
      write({ source: "log", ...JSON.parse(metadata.message) });
    } catch {
      write({ source: "log", raw: metadata.message });
    }
  }
  if (typeof metadata.error === "string") {
    write({
      source: "exception",
      exception: metadata.error,
      scriptVersion: workers.scriptVersion?.id
    });
    console.log(`[exception] ${metadata.error}`);
  }
}

function start(): void {
  if (stopping) return;
  child = spawn("cf", ["observability", "tail", "--worker", WORKER_NAME], {
    cwd: EXAMPLE_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env
  });

  let buffer = "";
  child.stdout?.on("data", (b: Buffer) => {
    buffer += b.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
  });
  child.stderr?.on("data", (b: Buffer) => {
    const text = b.toString().trim();
    if (text) console.error(`[cf] ${text}`);
  });
  child.on("close", () => {
    if (stopping) return;
    console.log("tail disconnected; reconnecting in 2s...");
    setTimeout(start, 2000);
  });
}

process.on("SIGINT", () => {
  stopping = true;
  try {
    child?.kill("SIGINT");
  } catch {
    // ignore
  }
  out.end();
  console.log(`\nSaved ${outPath}`);
  process.exit(0);
});

start();
