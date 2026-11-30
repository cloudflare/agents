/**
 * The records' writer never replaces a record it could not read.
 *
 *   pnpm run test:scripts (part of the package's `test`, so CI runs it)
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readClassOnlyRows, writeClassOnlyRows } from "./harness-records";

const row = (file: string, name: string) => ({
  file,
  test: name,
  reason: "r",
  mechanicsOnly: true
});

test("writes rows one file per test file and reads them back", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "records-"));
  writeClassOnlyRows(dir, [row("a.test.ts", "x"), row("b.test.ts", "y")]);
  assert.deepEqual(readClassOnlyRows(dir), {
    rows: [row("a.test.ts", "x"), row("b.test.ts", "y")],
    problems: []
  });
});

test("refuses to write when a record cannot be read, and leaves it as it was", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "records-"));
  writeClassOnlyRows(dir, [row("a.test.ts", "x")]);
  const broken = path.join(dir, "b.test.ts.json");
  writeFileSync(broken, "{ not json");

  // The unreadable file's rows are not among those given: writing would
  // delete it (no rows for b) or replace it.
  assert.throws(
    () => writeClassOnlyRows(dir, [row("a.test.ts", "x")]),
    /cannot be read/
  );
  assert.throws(
    () => writeClassOnlyRows(dir, [row("b.test.ts", "z")]),
    /cannot be read/
  );
  assert.equal(readFileSync(broken, "utf8"), "{ not json");
});
