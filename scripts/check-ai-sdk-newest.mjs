// Judges the test runs of the "newest AI SDK" CI leg against the list of
// failures that are known and owned (scripts/ai-sdk-newest-expected.json).
//
// It fails when a test that is not on the list fails, and when a test on the
// list passes (so the list only shrinks, and nothing is skipped wholesale).
//
// Usage: node scripts/check-ai-sdk-newest.mjs <vitest json report>...

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const expected = JSON.parse(
  readFileSync(new URL("./ai-sdk-newest-expected.json", import.meta.url))
);
const key = (file, title) => `${path.basename(file)} > ${title}`;
const known = new Map(
  expected.map((entry) => [key(entry.file, entry.test), entry])
);

const problems = [];
const failedAsExpected = new Set();
let total = 0;
for (const report of process.argv.slice(2)) {
  if (!existsSync(report)) {
    problems.push(`no report at ${report}: that run did not finish`);
    continue;
  }
  const { testResults } = JSON.parse(readFileSync(report, "utf8"));
  for (const file of testResults) {
    if (file.assertionResults.length === 0 && file.status === "failed") {
      problems.push(`${file.name} did not load: ${file.message}`);
    }
    for (const test of file.assertionResults) {
      total++;
      const id = key(file.name, test.title);
      if (test.status === "failed") {
        if (known.has(id)) failedAsExpected.add(id);
        else {
          problems.push(
            `FAILED, not on the list: ${id}\n    ${(test.failureMessages[0] ?? "").split("\n")[0]}`
          );
        }
      } else if (test.status === "passed" && known.has(id)) {
        problems.push(
          `PASSED, but is on the list of expected failures (remove it): ${id}`
        );
      }
    }
  }
}
for (const id of known.keys()) {
  if (!failedAsExpected.has(id) && !problems.some((p) => p.includes(id))) {
    problems.push(`on the list, but no such test ran: ${id}`);
  }
}

console.log(
  `${total} tests; ${failedAsExpected.size} failed as listed; ${problems.length} problem(s)`
);
for (const problem of problems) console.error(problem);
process.exit(problems.length === 0 ? 0 : 1);
