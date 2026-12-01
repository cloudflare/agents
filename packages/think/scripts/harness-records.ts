/**
 * The harness score's records, one file per test file, so that two units on
 * different test files never touch the same record:
 *
 *   harness-class-only/<test-file>.json  that file's class-only rows (a list)
 *   harness-compat/<test-file>.json      that file's score: { total, passed,
 *                                        passing } (passing: the test ids)
 *
 * The readers merge a directory back into the one list and the one
 * scoreboard the score script works with.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

/** One test file's score. */
export type FileRecord = { total: number; passed: number; passing: string[] };

/** The record file of a test file (relative to `src/tests`). */
export function recordFile(dir: string, testFile: string): string {
  return path.join(dir, `${testFile.replaceAll("/", "__")}.json`);
}

/** The test file a record file is for. */
export function testFileOf(recordPath: string): string {
  return path.basename(recordPath, ".json").replaceAll("__", "/");
}

/** The record files in a directory, sorted by name. */
export function recordFiles(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(dir, name));
}

/**
 * Every class-only row in a directory, merged in file order, and what is
 * wrong with the files' shape: each file holds a list, and each of its rows
 * names that file's test file.
 */
export function readClassOnlyRows(dir: string): {
  rows: unknown[];
  problems: string[];
} {
  const rows: unknown[] = [];
  const problems: string[] = [];
  for (const file of recordFiles(dir)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      problems.push(`${file} is not JSON: ${String(error)}`);
      continue;
    }
    if (!Array.isArray(parsed)) {
      problems.push(`${file} must hold a list`);
      continue;
    }
    const testFile = testFileOf(file);
    for (const row of parsed) {
      const named = (row as { file?: unknown } | null)?.file;
      if (named !== testFile) {
        problems.push(
          `${file}: a row names ${JSON.stringify(named)}; each row in it is for ${testFile}`
        );
      }
      rows.push(row);
    }
  }
  return { rows, problems };
}

/**
 * Write class-only rows, one file per test file; a file left empty goes.
 *
 * @throws If a record already in the directory cannot be read: the rows
 *   given were not read from it, so writing would replace or delete it.
 */
export function writeClassOnlyRows(
  dir: string,
  rows: ReadonlyArray<{ file: string }>
): void {
  const { problems } = readClassOnlyRows(dir);
  if (problems.length > 0) {
    throw new Error(
      `not writing ${dir}: a record there cannot be read, fix it first:\n${problems.join("\n")}`
    );
  }
  const byFile = new Map<string, Array<{ file: string }>>();
  for (const row of rows) {
    byFile.set(row.file, [...(byFile.get(row.file) ?? []), row]);
  }
  mkdirSync(dir, { recursive: true });
  for (const file of recordFiles(dir)) {
    if (!byFile.has(testFileOf(file))) rmSync(file);
  }
  for (const [testFile, fileRows] of byFile) {
    writeFileSync(
      recordFile(dir, testFile),
      `${JSON.stringify(fileRows, null, 2)}\n`
    );
  }
}

/** Every test file's score in a directory, by test file. */
export function readScoreRecords(dir: string): Record<string, FileRecord> {
  const records: Record<string, FileRecord> = {};
  for (const file of recordFiles(dir)) {
    records[testFileOf(file)] = JSON.parse(
      readFileSync(file, "utf8")
    ) as FileRecord;
  }
  return records;
}

/** Write each test file's score; a test file that is gone loses its record. */
export function writeScoreRecords(
  dir: string,
  records: Record<string, FileRecord>
): void {
  mkdirSync(dir, { recursive: true });
  for (const file of recordFiles(dir)) {
    if (!(testFileOf(file) in records)) rmSync(file);
  }
  for (const [testFile, record] of Object.entries(records)) {
    writeFileSync(
      recordFile(dir, testFile),
      `${JSON.stringify(record, null, 2)}\n`
    );
  }
}
