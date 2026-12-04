// Judges the test runs of the "newest AI SDK" CI leg against the list of
// failures that are known and owned (scripts/ai-sdk-newest-expected.json).
//
// It fails when a test that is not on the list fails, and when a test on the
// list passes (so the list only shrinks, and nothing is skipped wholesale).
//
// Each argument is a vitest JSON report and how its run ended:
// `<report>=<success|failure>`. A run that ended in failure with no failed
// test in its report (an unhandled error, a crash) is a problem too.
//
// With `--part` the reports are some of the suites (CI runs them in parts): a
// listed test whose file none of these runs loaded is another part's, as long
// as the file exists.
//
// Usage, from the repo root:
//   node scripts/check-ai-sdk-newest.mjs [--part] <report>=<outcome>...

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const expected = JSON.parse(
  readFileSync(new URL("./ai-sdk-newest-expected.json", import.meta.url))
);
// A test is its file's path in the repo and its title: two packages have
// files of the same name with tests of the same title.
const key = (file, title) =>
  `${path.relative(process.cwd(), path.resolve(file))} > ${title}`;
const known = new Map(
  expected.map((entry) => [key(entry.file, entry.test), entry])
);

const problems = [];
const failedAsExpected = new Set();
const filesRun = new Set();
let total = 0;
const part = process.argv.includes("--part");
for (const argument of process.argv.slice(2)) {
  if (argument === "--part") continue;
  const at = argument.lastIndexOf("=");
  const report = argument.slice(0, at);
  const outcome = argument.slice(at + 1);
  if (at < 0 || (outcome !== "success" && outcome !== "failure")) {
    problems.push(`expected <report>=<success|failure>, got ${argument}`);
    continue;
  }
  let failedInReport = 0;
  if (!existsSync(report)) {
    problems.push(`no report at ${report}: that run did not finish`);
    continue;
  }
  const { testResults } = JSON.parse(readFileSync(report, "utf8"));
  for (const file of testResults) {
    filesRun.add(path.relative(process.cwd(), path.resolve(file.name)));
    if (file.assertionResults.length === 0 && file.status === "failed") {
      problems.push(`${file.name} did not load: ${file.message}`);
    }
    for (const test of file.assertionResults) {
      total++;
      const id = key(file.name, test.title);
      if (test.status === "failed") {
        failedInReport++;
        const message = test.failureMessages.join("\n");
        const entry = known.get(id);
        // An entry may say how the test fails (`fails`): a listed test that
        // fails another way (a timeout, a new fault) is not the known one.
        if (entry && (!entry.fails || message.includes(entry.fails))) {
          failedAsExpected.add(id);
        } else if (entry) {
          problems.push(
            `FAILED, but not the way the list says ("${entry.fails}"): ${id}\n    ${message.split("\n")[0]}`
          );
        } else {
          problems.push(
            `FAILED, not on the list: ${id}\n    ${message.split("\n")[0]}`
          );
        }
      } else if (test.status === "passed" && known.has(id)) {
        problems.push(
          `PASSED, but is on the list of expected failures (remove it): ${id}`
        );
      }
    }
  }
  if (outcome === "failure" && failedInReport === 0) {
    problems.push(
      `the run behind ${report} ended in failure with no failed test in its report (an unhandled error?)`
    );
  }
}
for (const [id, entry] of known) {
  if (failedAsExpected.has(id) || problems.some((p) => p.includes(id))) {
    continue;
  }
  const file = path.relative(process.cwd(), path.resolve(entry.file));
  if (part && !filesRun.has(file)) {
    if (!existsSync(file)) {
      problems.push(`on the list, but there is no such file: ${id}`);
    }
    continue;
  }
  problems.push(`on the list, but no such test ran: ${id}`);
}

console.log(
  `${total} tests; ${failedAsExpected.size} failed as listed; ${problems.length} problem(s)`
);
for (const problem of problems) console.error(problem);
process.exit(problems.length === 0 ? 0 : 1);
