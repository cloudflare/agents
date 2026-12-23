/**
 * Repository rules that oxlint and TypeScript cannot express. Each is a file
 * in `checks/` that default-exports a `Check` (see `types.ts`); adding one
 * touches nothing else. `pnpm run check` runs them all.
 *
 * Each check first runs on its own self-test trees: its `bad` tree must
 * yield a violation and its `good` tree none, so a check that stops seeing
 * anything fails. Then it runs on the repository. Exit code 1 on any
 * violation or failed self-test.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { memoryContext, treeContext } from "./context.ts";
import type { Check, Violation } from "./types.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const CHECKS = resolve(import.meta.dirname, "checks");

function format(violation: Violation, check: string): string {
  const where = violation.line
    ? `${violation.file}:${violation.line}`
    : violation.file;
  return `${where}: ${violation.message} [${check}]`;
}

const checks: Check[] = [];
for (const file of readdirSync(CHECKS).filter((f) => f.endsWith(".ts"))) {
  checks.push((await import(pathToFileURL(join(CHECKS, file)).href)).default);
}

const failures: string[] = [];
const repository = treeContext(ROOT);
for (const check of checks) {
  if (check.run(memoryContext(check.selfTest.bad)).length === 0) {
    failures.push(`self-test ${check.name}: its bad tree yields no violation`);
  }
  for (const violation of check.run(memoryContext(check.selfTest.good))) {
    failures.push(`self-test ${check.name}: ${format(violation, check.name)}`);
  }
  for (const violation of check.run(repository)) {
    failures.push(format(violation, check.name));
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(`Conventions: ${failures.length} failures.`);
  process.exit(1);
}
console.log(`Conventions: ${checks.length} checks pass.`);
