/**
 * The records' writer never replaces a record it could not read.
 *
 *   pnpm run test:scripts (part of the package's `test`, so CI runs it)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readClassOnlyRows, writeClassOnlyRows } from "./harness-records";

const row = (file: string, name: string) => ({
  file,
  test: name,
  reason: "r",
  mechanicsOnly: true
});

/** A directory for one test, removed when the test ends. */
function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "records-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("the class-only records", () => {
  it("writes rows one file per test file and reads them back", () => {
    const dir = scratch();
    writeClassOnlyRows(dir, [row("a.test.ts", "x"), row("b.test.ts", "y")]);
    expect(readClassOnlyRows(dir)).toEqual({
      rows: [row("a.test.ts", "x"), row("b.test.ts", "y")],
      problems: []
    });
  });

  it("refuses to write when a record cannot be read, and leaves it as it was", () => {
    const dir = scratch();
    writeClassOnlyRows(dir, [row("a.test.ts", "x")]);
    const broken = path.join(dir, "b.test.ts.json");
    writeFileSync(broken, "{ not json");

    // The unreadable file's rows are not among those given: writing would
    // delete it (no rows for b) or replace it.
    expect(() => writeClassOnlyRows(dir, [row("a.test.ts", "x")])).toThrow(
      /cannot be read/
    );
    expect(() => writeClassOnlyRows(dir, [row("b.test.ts", "z")])).toThrow(
      /cannot be read/
    );
    expect(readFileSync(broken, "utf8")).toBe("{ not json");
  });
});
