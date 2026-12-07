/**
 * The conventions runner: repository rules that oxlint and TypeScript cannot
 * express, each a file in `scripts/conventions/checks/` that default-exports
 * a `Check` (see `types.ts`). Adding a check adds a file and touches nothing
 * shared, except its entries in the baseline.
 *
 *   tsx scripts/conventions/run.ts                 self-tests, then every check
 *   tsx scripts/conventions/run.ts --only <name>   self-tests, then one check
 *   tsx scripts/conventions/run.ts --prune         remove baseline entries that no longer violate
 *   tsx scripts/conventions/run.ts --init <name>   baseline the current violations of a new check
 *
 * Every run first tests the runner itself and runs each check's self-test
 * (its `bad` tree must yield a violation, its `good` tree none). A violation
 * fails unless `scripts/conventions/baseline.json` lists it under the check's
 * name, as `<file>` or `<file>#<key>`; a baseline entry that no longer
 * violates fails too, until `--prune` removes it. Nothing adds entries except
 * `--init`, and only for a check with none yet. Exit code 1 on any failure.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Baseline,
  baselineEntry,
  compareWithBaseline,
  readBaseline,
  writeBaseline
} from "./baseline.ts";
import {
  globToRegExp,
  memoryContext,
  parseJsonc,
  treeContext
} from "./context.ts";
import type { Check, Context, Violation } from "./types.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const CHECKS_DIR = resolve(import.meta.dirname, "checks");
const BASELINE = resolve(import.meta.dirname, "baseline.json");
const BASELINE_NAME = relative(ROOT, BASELINE);
const RUN = "tsx scripts/conventions/run.ts";

function format(violation: Violation, check: string): string {
  const where = violation.line
    ? `${violation.file}:${violation.line}`
    : violation.file;
  return `${where}: ${violation.message} [${check}]`;
}

function same(actual: unknown, expected: unknown): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

/** The runner's own tests: globs, JSONC, the in-memory tree and the baseline comparison. */
function runnerSelfTest(): string[] {
  const problems: string[] = [];
  const globs: [string, string, boolean][] = [
    ["**/wrangler.jsonc", "wrangler.jsonc", true],
    ["**/wrangler.jsonc", "examples/a/wrangler.jsonc", true],
    ["**/wrangler.jsonc", ".github/a/wrangler.jsonc", true],
    ["**/wrangler.jsonc", "examples/a/wrangler.jsonc.bak", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    [".changeset/*.md", ".changeset/a.md", true],
    [".changeset/*.md", ".changeset/sub/a.md", false],
    ["**/dist/**", "packages/a/dist/index.js", true],
    ["**/dist/**", "dist/index.js", true],
    ["**/dist/**", "packages/a/distribution/index.js", false],
    ["examples/*/src/**/*.{ts,tsx}", "examples/a/src/b/c.tsx", true],
    ["examples/*/src/**/*.{ts,tsx}", "examples/a/src/c.ts", true],
    ["examples/*/src/**/*.{ts,tsx}", "examples/a/b/src/c.ts", false],
    ["file?.[jt]s", "file1.ts", true],
    ["file?.[!j]s", "file1.js", false],
    ["a+b(c).md", "a+b(c).md", true]
  ];
  for (const [glob, path, expected] of globs) {
    if (globToRegExp(glob).test(path) !== expected) {
      problems.push(`glob ${glob} ${expected ? "misses" : "matches"} ${path}`);
    }
  }

  for (const [file, expected] of [
    ["wrangler-config.ts", true],
    ["wrangler-config.mts", false],
    ["wrangler-config.js", false],
    ["types.d.ts", false]
  ] as const) {
    if (isCheckFile(file) !== expected) {
      problems.push(`${file} is ${expected ? "not " : ""}taken for a check`);
    }
  }

  const jsonc = parseJsonc(
    '{\n  // a comment\n  "a": "x//y,}", /* block */\n  "b": [1, 2,],\n}\n'
  );
  if (!same(jsonc, { a: "x//y,}", b: [1, 2] })) {
    problems.push(`parseJsonc gave ${JSON.stringify(jsonc)}`);
  }

  const tree = memoryContext({
    "src/a.ts": "a",
    "src/b/c.ts": "c",
    "README.md": "r",
    "x.jsonc": '{ "k": 1, }'
  });
  if (
    !same(tree.files("src/**/*.ts", "*.md"), [
      "README.md",
      "src/a.ts",
      "src/b/c.ts"
    ])
  ) {
    problems.push("memory tree files() lists the wrong files");
  }
  if (!tree.exists("src/b") || !tree.exists("src/a.ts") || tree.exists("sr")) {
    problems.push("memory tree exists() is wrong for folders or files");
  }
  if (
    tree.read("src/a.ts") !== "a" ||
    !same(tree.readJsonc("x.jsonc"), { k: 1 })
  ) {
    problems.push("memory tree read() or readJsonc() is wrong");
  }

  const result = compareWithBaseline(
    [
      { file: "a.ts", line: 3, message: "m" },
      { file: "b.ts", key: "k", message: "m" },
      { file: "d.ts", key: "k", message: "m" }
    ],
    ["a.ts", "c.ts", "d.ts"]
  );
  if (
    !same(result.fresh.map(baselineEntry), ["b.ts#k", "d.ts#k"]) ||
    !same(result.baselined.map(baselineEntry), ["a.ts"]) ||
    !same(result.stale, ["c.ts", "d.ts"])
  ) {
    problems.push(
      "baseline comparison is wrong (an entry must match file or file#key, never the line)"
    );
  }
  return problems;
}

function isCheckFile(file: string): boolean {
  return file.endsWith(".ts") && !file.endsWith(".d.ts");
}

/** Thrown when a check's run() resolves to something other than an array. */
class NotAnArray extends Error {}

async function runCheck(check: Check, context: Context): Promise<Violation[]> {
  const result: unknown = await check.run(context);
  if (!Array.isArray(result)) {
    throw new NotAnArray(
      `run() returned ${result === null ? "null" : typeof result}, not an array of violations`
    );
  }
  return result as Violation[];
}

function describeThrow(error: unknown): string {
  if (error instanceof NotAnArray) return error.message;
  return `threw ${error instanceof Error ? error.stack : error}`;
}

async function loadChecks(): Promise<{ checks: Check[]; problems: string[] }> {
  const checks: Check[] = [];
  const problems: string[] = [];
  const entries = (
    existsSync(CHECKS_DIR) ? readdirSync(CHECKS_DIR) : []
  ).sort();
  const files = entries.filter(isCheckFile);
  for (const file of entries.filter((entry) => !isCheckFile(entry))) {
    problems.push(
      `${relative(ROOT, join(CHECKS_DIR, file))}: is not loaded; a check is a .ts file (not .d.ts) directly in ${relative(ROOT, CHECKS_DIR)}/, so rename it or move it out`
    );
  }
  for (const file of files) {
    const where = relative(ROOT, join(CHECKS_DIR, file));
    const check = (await import(pathToFileURL(join(CHECKS_DIR, file)).href))
      .default as Partial<Check> | undefined;
    if (
      !check ||
      typeof check.name !== "string" ||
      !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(check.name) ||
      typeof check.rule !== "string" ||
      check.rule === "" ||
      typeof check.run !== "function" ||
      typeof check.selfTest?.bad !== "object" ||
      typeof check.selfTest?.good !== "object"
    ) {
      problems.push(
        `${where}: must default-export a Check with a kebab-case name, a rule, run() and selfTest { bad, good }`
      );
      continue;
    }
    if (checks.some((other) => other.name === check.name)) {
      problems.push(`${where}: a second check named ${check.name}`);
      continue;
    }
    checks.push(check as Check);
  }
  return { checks, problems };
}

async function selfTest(check: Check): Promise<string[]> {
  const problems: string[] = [];
  try {
    const bad = await runCheck(check, memoryContext(check.selfTest.bad));
    if (bad.length === 0) problems.push("its bad tree yields no violation");
    const good = await runCheck(check, memoryContext(check.selfTest.good));
    for (const violation of good) {
      problems.push(`its good tree yields ${format(violation, check.name)}`);
    }
  } catch (error) {
    problems.push(describeThrow(error));
  }
  return problems;
}

function argument(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`${flag} needs a check name.`);
    process.exit(1);
  }
  return value;
}

const only = argument("--only") ?? argument("--init");
const init = argument("--init");
const prune = process.argv.includes("--prune");

const failures: string[] = [];
for (const problem of runnerSelfTest()) {
  failures.push(`runner self-test: ${problem}`);
}
const loaded = await loadChecks();
failures.push(...loaded.problems);
const selected = only
  ? loaded.checks.filter((check) => check.name === only)
  : loaded.checks;
if (only && selected.length === 0) {
  console.error(
    `No check named ${only}. Checks: ${loaded.checks.map((c) => c.name).join(", ")}.`
  );
  process.exit(1);
}
for (const check of selected) {
  for (const problem of await selfTest(check)) {
    failures.push(`self-test ${check.name}: ${problem}`);
  }
}
if ((init || prune) && failures.length > 0) {
  console.error(failures.join("\n"));
  console.error("Self-tests failed; the baseline is unchanged.");
  process.exit(1);
}

const context = treeContext(ROOT);
const found = new Map<string, Violation[]>();
for (const check of selected) {
  try {
    found.set(check.name, await runCheck(check, context));
  } catch (error) {
    failures.push(`${check.name}: ${describeThrow(error)}`);
  }
}

const baseline: Baseline = readBaseline(BASELINE);

if (init) {
  if ((baseline[init] ?? []).length > 0) {
    console.error(
      `${BASELINE_NAME} already lists ${init}. --init is for a new check; fix violations or ${RUN} --prune instead.`
    );
    process.exit(1);
  }
  baseline[init] = (found.get(init) ?? []).map(baselineEntry);
  writeBaseline(BASELINE, ROOT, baseline);
  console.log(
    `Baselined ${new Set(baseline[init]).size} entries of ${init} in ${BASELINE_NAME}.`
  );
  process.exit(failures.length > 0 ? 1 : 0);
}

let removed = 0;
let baselinedCount = 0;
for (const check of selected) {
  const violations = found.get(check.name);
  if (!violations) continue;
  const entries = baseline[check.name] ?? [];
  const result = compareWithBaseline(violations, entries);
  baselinedCount += result.baselined.length;
  for (const violation of result.fresh) {
    failures.push(format(violation, check.name));
  }
  if (prune) {
    removed += result.stale.length;
    baseline[check.name] = entries.filter(
      (entry) => !result.stale.includes(entry)
    );
  } else {
    for (const entry of result.stale) {
      failures.push(
        `${BASELINE_NAME}: "${entry}" no longer violates; run ${RUN} --prune to remove it [${check.name}]`
      );
    }
  }
}
if (!only) {
  for (const name of Object.keys(baseline)) {
    if (loaded.checks.some((check) => check.name === name)) continue;
    if (prune) {
      removed += baseline[name].length;
      delete baseline[name];
    } else {
      failures.push(
        `${BASELINE_NAME}: entries for ${name}, which is not a check; run ${RUN} --prune to remove them`
      );
    }
  }
}
if (prune) {
  writeBaseline(BASELINE, ROOT, baseline);
  console.log(`Removed ${removed} baseline entries from ${BASELINE_NAME}.`);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(`Conventions: ${failures.length} failures.`);
  process.exit(1);
}
console.log(
  `Conventions: ${selected.length} checks pass (${baselinedCount} baselined violations in ${BASELINE_NAME}).`
);
