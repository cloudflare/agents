/**
 * Split the harness score's two single records into one file per test file,
 * check that the split holds the same rows, and append rows from an old
 * single list.
 *
 *   tsx scripts/harness-records-split.ts --split <class-only.json> <compat.json>
 *       write harness-class-only/ and harness-compat/ from the two files
 *   tsx scripts/harness-records-split.ts --check <git ref>
 *       compare the directories, merged, with the two files at that ref:
 *       exits 1 unless they hold the same rows
 *   tsx scripts/harness-records-split.ts --append <rows.json>
 *       append each row of a list to its test file's class-only record
 *       (a row already there is skipped): for a unit written against the
 *       single harness-class-only.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  readClassOnlyRows,
  readScoreRecords,
  writeClassOnlyRows,
  writeScoreRecords,
  type FileRecord
} from "./harness-records";

type Row = { file: string };
type OldScoreboard = {
  total: number;
  passed: number;
  files: Record<string, { total: number; passed: number }>;
  passing: string[];
};

const packageDir = path.join(import.meta.dirname, "..");
const classOnlyDir = path.join(packageDir, "harness-class-only");
const scoreDir = path.join(packageDir, "harness-compat");

/** One file's score records from the old single scoreboard. */
function splitScore(old: OldScoreboard): Record<string, FileRecord> {
  const records: Record<string, FileRecord> = {};
  for (const [file, { total, passed }] of Object.entries(old.files)) {
    records[file] = {
      total,
      passed,
      passing: old.passing.filter((test) => test.startsWith(`${file} > `))
    };
  }
  return records;
}

/** What differs between the directories, merged, and the two old files. */
export function compare(
  oldRows: readonly Row[],
  oldScore: OldScoreboard
): string[] {
  const problems: string[] = [];
  const { rows, problems: shape } = readClassOnlyRows(classOnlyDir);
  problems.push(...shape);
  // Row for row: the same rows, each test file's in the same order.
  const byFile = (list: readonly unknown[]) => {
    const map = new Map<string, string[]>();
    for (const row of list) {
      const file = (row as Row).file;
      map.set(file, [...(map.get(file) ?? []), JSON.stringify(row)]);
    }
    return map;
  };
  const before = byFile(oldRows);
  const after = byFile(rows);
  if (rows.length !== oldRows.length) {
    problems.push(`class-only: ${rows.length} rows, was ${oldRows.length}`);
  }
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(file) ?? [];
    const b = after.get(file) ?? [];
    if (a.length !== b.length || a.some((row, i) => row !== b[i])) {
      problems.push(`class-only: ${file} differs`);
    }
  }
  const records = readScoreRecords(scoreDir);
  const oldFiles = Object.keys(oldScore.files).sort();
  const newFiles = Object.keys(records).sort();
  if (JSON.stringify(oldFiles) !== JSON.stringify(newFiles)) {
    problems.push("compat: the test files differ");
  }
  for (const file of oldFiles) {
    const old = oldScore.files[file];
    const now = records[file];
    if (!now || now.total !== old.total || now.passed !== old.passed) {
      problems.push(`compat: ${file}'s counts differ`);
    }
  }
  const passing = Object.values(records).flatMap((record) => record.passing);
  if (
    JSON.stringify([...passing].sort()) !==
    JSON.stringify([...oldScore.passing].sort())
  ) {
    problems.push(
      `compat: the passing tests differ (${passing.length}, was ${oldScore.passing.length})`
    );
  }
  const sum = (key: "total" | "passed") =>
    Object.values(records).reduce((n, record) => n + record[key], 0);
  if (sum("total") !== oldScore.total || sum("passed") !== oldScore.passed) {
    problems.push("compat: the totals differ");
  }
  if (problems.length === 0) {
    console.log(
      `identical: ${rows.length} class-only rows in ${after.size} files; ${passing.length} passing of ${sum("total")} tests in ${newFiles.length} files`
    );
  }
  return problems;
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "--split") {
  const [classOnlyJson, compatJson] = args;
  writeClassOnlyRows(
    classOnlyDir,
    JSON.parse(readFileSync(classOnlyJson, "utf8")) as Row[]
  );
  writeScoreRecords(
    scoreDir,
    splitScore(JSON.parse(readFileSync(compatJson, "utf8")) as OldScoreboard)
  );
} else if (mode === "--check") {
  const ref = args[0];
  const show = (file: string) =>
    execFileSync("git", ["show", `${ref}:packages/think/${file}`], {
      cwd: packageDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    });
  const problems = compare(
    JSON.parse(show("harness-class-only.json")) as Row[],
    JSON.parse(show("harness-compat.json")) as OldScoreboard
  );
  for (const problem of problems) console.error(problem);
  process.exit(problems.length === 0 ? 0 : 1);
} else if (mode === "--append") {
  const { rows, problems } = readClassOnlyRows(classOnlyDir);
  if (problems.length > 0) {
    // Never write over a record this run could not read.
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  const have = new Set(rows.map((row) => JSON.stringify(row)));
  const added = (JSON.parse(readFileSync(args[0], "utf8")) as Row[]).filter(
    (row) => !have.has(JSON.stringify(row))
  );
  writeClassOnlyRows(classOnlyDir, [...(rows as Row[]), ...added]);
  console.log(`appended ${added.length} rows`);
} else {
  console.error(
    "usage: --split <class-only.json> <compat.json> | --check <ref> | --append <rows.json>"
  );
  process.exit(2);
}
