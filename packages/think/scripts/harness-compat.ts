/**
 * Run Think's workers suite against the harness-backed Think and keep score.
 *
 *   pnpm test:harness          run everything, rewrite harness-compat.md and
 *                              the score records in harness-compat/
 *   pnpm test:harness --check  run everything, fail if a test that passed in
 *                              the records fails now
 *
 * The denominator is every test the normal suite collects, so a file that
 * fails to load under the harness counts all its tests as failing. Tests
 * listed in harness-class-only/ are left out of the headline: each has
 * a successor, which must exist and pass in the same run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkClassOnly,
  classOnlyTable,
  isMechanicsOnly,
  isProbeCovered,
  isRuledOut,
  readClassOnly,
  testId
} from "./harness-class-only";
import {
  readScoreRecords,
  writeScoreRecords,
  type FileRecord
} from "./harness-records";

type ListedTest = { name: string; file: string };
type AssertionResult = {
  ancestorTitles: string[];
  title: string;
  status: string;
};
type RunReport = {
  testResults: Array<{ name: string; assertionResults: AssertionResult[] }>;
};
type Scoreboard = {
  total: number;
  passed: number;
  /** Tests that fail when Think cannot be constructed: they need Think. */
  needThink: number;
  /** Of those, the ones that pass against the harness-backed Think. */
  needThinkPassed: number;
  /** Tests left out of both: class-only, each with a successor, mechanics-only, probe-covered or ruled out. */
  classOnly: number;
  /** Of those, the mechanics-only ones, which have no successor. */
  mechanicsOnly: number;
  /** Of those, the probe-covered ones: a deployed scenario, no successor. */
  probeCovered: number;
  /** Of those, the ruled-out ones: a written ruling, no successor. */
  ruledOut: number;
  files: Record<string, { total: number; passed: number }>;
  passing: string[];
};

const packageDir = path.join(import.meta.dirname, "..");
const scoreDir = path.join(packageDir, "harness-compat");
const scoreboardMd = path.join(packageDir, "harness-compat.md");
const classOnlyDir = path.join(packageDir, "harness-class-only");
const check = process.argv.includes("--check");
const work = mkdtempSync(path.join(tmpdir(), "think-harness-"));

function vitest(args: string[], env: Record<string, string> = {}): void {
  spawnSync("pnpm", ["exec", "vitest", ...args], {
    cwd: packageDir,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, ...env }
  });
}

/** Ids of the tests a JSON report records as passing. */
function passedIn(reportFile: string): Set<string> {
  const report = existsSync(reportFile)
    ? (JSON.parse(readFileSync(reportFile, "utf8")) as RunReport)
    : { testResults: [] };
  const ids = new Set<string>();
  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      if (test.status !== "passed") continue;
      ids.add(id(file.name, [...test.ancestorTitles, test.title].join(" > ")));
    }
  }
  return ids;
}

function relative(file: string): string {
  return path.relative(path.join(packageDir, "src", "tests"), file);
}

function id(file: string, name: string): string {
  return testId(relative(file), name);
}

// 1. Every test the normal suite has.
const inventoryFile = path.join(work, "inventory.json");
vitest(["list", "-c", "src/tests/vitest.config.ts", `--json=${inventoryFile}`]);
if (!existsSync(inventoryFile)) {
  console.error("Could not list the Think test suite.");
  process.exit(1);
}
const inventory = JSON.parse(
  readFileSync(inventoryFile, "utf8")
) as ListedTest[];

// 2. The same suite against the harness-backed Think.
const reportFile = path.join(work, "report.json");
vitest([
  "--run",
  "-c",
  "src/tests/vitest.harness.config.ts",
  "--reporter=dot",
  "--reporter=json",
  `--outputFile.json=${reportFile}`
]);
const passedIds = passedIn(reportFile);

// 2b. And against a Think that cannot be constructed: whatever still passes
// never constructs Think, so it is not evidence about the harness.
const absentFile = path.join(work, "absent.json");
vitest(
  [
    "--run",
    "-c",
    "src/tests/vitest.harness.config.ts",
    "--reporter=dot",
    "--reporter=json",
    `--outputFile.json=${absentFile}`
  ],
  { THINK_COMPAT_TARGET: "absent" }
);
const withoutThink = passedIn(absentFile);

// 3. Score against the inventory. A class-only test is in the per-file
// counts and in `passing` like any other, and out of the headline.
const classOnly = readClassOnly(classOnlyDir);
const mechanicsOnly = classOnly.entries.filter(isMechanicsOnly).length;
const probeCovered = classOnly.entries.filter(isProbeCovered).length;
const ruledOut = classOnly.entries.filter(isRuledOut).length;
const classOnlyIds = new Set(
  classOnly.entries.map((entry) => testId(entry.file, entry.test))
);
const classOnlyProblems = [
  ...classOnly.problems,
  ...checkClassOnly(
    classOnly.entries,
    new Set(inventory.map((test) => id(test.file, test.name))),
    passedIds,
    withoutThink
  )
];
const files: Scoreboard["files"] = {};
const passing: string[] = [];
let needThink = 0;
let needThinkPassed = 0;
for (const test of inventory) {
  const key = relative(test.file);
  const current = id(test.file, test.name);
  files[key] ??= { total: 0, passed: 0 };
  files[key].total += 1;
  const needsThink = !withoutThink.has(current) && !classOnlyIds.has(current);
  if (needsThink) needThink += 1;
  if (passedIds.has(current)) {
    files[key].passed += 1;
    passing.push(current);
    if (needsThink) needThinkPassed += 1;
  }
}
passing.sort();
const scoreboard: Scoreboard = {
  total: inventory.length,
  passed: passing.length,
  needThink,
  needThinkPassed,
  classOnly: classOnlyIds.size,
  mechanicsOnly,
  probeCovered,
  ruledOut,
  files: Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b))
  ),
  passing
};

const percent = (passed: number, total: number) =>
  total === 0 ? "0%" : `${Math.floor((passed / total) * 100)}%`;
const apart = [
  ...(mechanicsOnly > 0 ? [`${mechanicsOnly} of them mechanics-only`] : []),
  ...(probeCovered > 0 ? [`${probeCovered} probe-covered`] : []),
  ...(ruledOut > 0 ? [`${ruledOut} ruled out`] : [])
];
const headline =
  apart.length === 0
    ? `${needThinkPassed} of ${needThink} (${classOnlyIds.size} class-only, each with a successor)`
    : `${needThinkPassed} of ${needThink} (${classOnlyIds.size} class-only, ${apart.join(", ")}, the rest each with a successor)`;
console.log(
  `\nThink on ThinkHarness: ${headline} tests that construct Think pass (${percent(needThinkPassed, needThink)}); ${scoreboard.passed} of all ${scoreboard.total}.`
);
// A list that does not hold is never recorded, and fails the check.
if (classOnlyProblems.length > 0) {
  console.error("\nharness-class-only/ does not hold:");
  for (const problem of classOnlyProblems) console.error(`  ${problem}`);
  process.exit(1);
}

if (check) {
  const recorded = {
    passing: Object.values(readScoreRecords(scoreDir)).flatMap(
      (record) => record.passing
    )
  };
  const now = new Set(passing);
  // A class-only test is meant to fail on the harness once its successor
  // replaces it: its leaving the passing list is not a regression.
  const regressions = recorded.passing.filter(
    (test) => !now.has(test) && !classOnlyIds.has(test)
  );
  const recordedSet = new Set(recorded.passing);
  const gains = passing.filter((test) => !recordedSet.has(test));
  if (gains.length > 0) {
    console.log(
      `${gains.length} more tests pass than harness-compat/ records. Run pnpm test:harness to record them.`
    );
  }
  if (regressions.length > 0) {
    console.error(`\n${regressions.length} tests that passed now fail:`);
    for (const test of regressions) console.error(`  ${test}`);
    process.exit(1);
  }
  process.exit(0);
}

const records: Record<string, FileRecord> = {};
for (const [file, { total, passed }] of Object.entries(scoreboard.files)) {
  records[file] = {
    total,
    passed,
    passing: passing.filter((test) => test.startsWith(`${file} > `))
  };
}
writeScoreRecords(scoreDir, records);
const rows = Object.entries(scoreboard.files).map(
  ([file, { total, passed }]) =>
    `| \`${file}\` | ${passed} / ${total} | ${percent(passed, total)} |`
);
writeFileSync(
  scoreboardMd,
  `# Think on ThinkHarness

Generated by \`pnpm test:harness\`. Do not edit by hand.

Think's workers suite, run against the harness-backed Think in
\`src/harness/think.ts\` instead of \`src/think.ts\`. When every test passes,
Think moves onto \`agents/harness/think\`.

The headline counts only tests that construct Think: the run is repeated
against a Think that throws when constructed, and a test that still passes
there (one that tests a module Think uses, such as extensions or fetch
tools) is left out of it. A failing test that reaches a Think feature the
harness-backed class does not have yet fails with "Think.<name> is not
supported by the harness-backed Think yet".

**${headline} tests that construct Think pass (${percent(needThinkPassed, needThink)}).** Across the whole suite, ${scoreboard.passed} of ${scoreboard.total}.

A class-only test reaches its behaviour through something private to the
Think class. It is left out of the headline, it has a successor that
asserts the same behaviour through the public API, and it is listed at the
end. The per-file counts below include it.

| File | Passing | |
| --- | --- | --- |
${rows.join("\n")}
${classOnlyTable(classOnly.entries)}`
);
spawnSync("pnpm", ["exec", "oxfmt", scoreboardMd, scoreDir], {
  cwd: packageDir,
  stdio: "ignore"
});
console.log("Wrote harness-compat.md and harness-compat/.");
