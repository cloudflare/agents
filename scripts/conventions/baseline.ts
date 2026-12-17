/**
 * The baseline: violations that existed when a check was added, recorded in
 * `scripts/conventions/baseline.json` as `{ "<check name>": ["<file>" or
 * "<file>#<key>", ...] }` so that the check can fail on new ones only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Violation } from "./types.ts";

export type Baseline = Record<string, string[]>;

/** The baseline entry for a violation: its file, and its key when it has one. Never its line. */
export function baselineEntry(violation: Violation): string {
  return violation.key ? `${violation.file}#${violation.key}` : violation.file;
}

export interface Comparison {
  /** Violations without a baseline entry: these fail. */
  fresh: Violation[];
  /** Violations with a baseline entry: these pass. */
  baselined: Violation[];
  /** Baseline entries that no longer violate: these fail until pruned. */
  stale: string[];
}

export function compareWithBaseline(
  violations: Violation[],
  entries: readonly string[]
): Comparison {
  const allowed = new Set(entries);
  const seen = new Set(violations.map(baselineEntry));
  return {
    fresh: violations.filter((v) => !allowed.has(baselineEntry(v))),
    baselined: violations.filter((v) => allowed.has(baselineEntry(v))),
    stale: entries.filter((entry) => !seen.has(entry))
  };
}

export function readBaseline(path: string): Baseline {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Baseline;
}

/** Writes the baseline with checks and entries sorted and empty checks dropped, formatted as oxfmt wants. */
export function writeBaseline(path: string, root: string, baseline: Baseline) {
  const sorted: Baseline = {};
  for (const name of Object.keys(baseline).sort()) {
    const entries = [...new Set(baseline[name])].sort();
    if (entries.length > 0) sorted[name] = entries;
  }
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
  execFileSync(join(root, "node_modules/.bin/oxfmt"), ["--write", path], {
    cwd: root,
    stdio: "ignore"
  });
}
