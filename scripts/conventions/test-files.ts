/**
 * Which files are tests, for the checks that treat tests differently from
 * the code they test: files in a `test/`, `tests/`, `__tests__/`, `tests-d/`
 * or `<name>-tests/` folder, `*.test.*`, `*.spec.*` and `*.test-d.ts` files,
 * and vitest configuration.
 */

const TEST_FOLDER = /(^|\/)(tests?|__tests__|tests-d|[^/]+-tests)\//;
const TEST_FILE = /\.(test|spec|test-d)\.[cm]?[jt]sx?$/;
const VITEST_CONFIG = /(^|\/)vitest\.(config|workspace)(\.[^/]+)?\.[cm]?[jt]s$/;

export function isTestFile(path: string): boolean {
  return (
    TEST_FOLDER.test(path) || TEST_FILE.test(path) || VITEST_CONFIG.test(path)
  );
}

/** Globs of the source files the test checks read: TypeScript and JavaScript. */
export const SCRIPT_GLOBS = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"];
