/**
 * The tests of `packages/agents` mirror its source modules: a folder
 * `src/tests/<module>/` holds the tests of `src/<module>/` (or of
 * `src/<module>.ts`), so a module's tests are found from its path. The
 * folders of shared test code have no module and are listed in
 * `SHARED_TEST_FOLDERS`. Only the folders directly under `src/tests/` are
 * checked.
 */
import type { Check, Context, Violation } from "../types.ts";

const SRC = "packages/agents/src";
const TESTS = `${SRC}/tests`;

/** Folders of `src/tests/` for code that tests share, not tests of one module. */
const SHARED_TEST_FOLDERS = new Set([
  "agents",
  "capabilities",
  "helpers",
  "shared"
]);

function run(ctx: Context): Violation[] {
  const folders = new Set<string>();
  for (const file of ctx.files(`${TESTS}/*/**`)) {
    folders.add(file.slice(TESTS.length + 1).split("/")[0]);
  }
  const violations: Violation[] = [];
  for (const folder of [...folders].sort()) {
    if (SHARED_TEST_FOLDERS.has(folder)) continue;
    const mirrored =
      ctx.exists(`${SRC}/${folder}`) ||
      ["ts", "tsx"].some((extension) =>
        ctx.exists(`${SRC}/${folder}.${extension}`)
      );
    if (mirrored) continue;
    violations.push({
      file: `${TESTS}/${folder}/`,
      message: `Matches no source module (no ${SRC}/${folder}/ or ${folder}.ts): name a test folder after the top-level module under src/ whose tests it holds (src/tests/<module>/ for src/<module>/), or put shared test code in agents/, capabilities/, helpers/ or shared/.`
    });
  }
  return violations;
}

export default {
  name: "test-folders-mirror-source",
  rule: "Tests mirror source modules (src/<module> ↔ src/tests/<module>).",
  run,
  selfTest: {
    bad: {
      "packages/agents/src/chat/chat-host.ts": "export {};",
      "packages/agents/src/tests/chat-host/a.test.ts": "export {};"
    },
    good: {
      "packages/agents/src/chat/chat-host.ts": "export {};",
      "packages/agents/src/schedule.ts": "export {};",
      "packages/agents/src/tests/chat/chat-host.test.ts": "export {};",
      "packages/agents/src/tests/schedule/timing.test.ts": "export {};",
      "packages/agents/src/tests/shared/harness.ts": "export {};",
      "packages/agents/src/tests/alarms.test.ts": "export {};"
    }
  }
} satisfies Check;
