/**
 * The two kinds of `Context` a check runs against: the repository's working
 * tree, and an in-memory tree for a check's self-test.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import type { Context } from "./types.ts";

function contextOver(
  list: string[],
  exists: (path: string) => boolean,
  read: (path: string) => string
): Context {
  const sorted = [...new Set(list)].sort();
  return {
    files: (...globs) =>
      globs.length === 0
        ? sorted
        : sorted.filter((file) =>
            globs.some((glob) => matchesGlob(file, glob))
          ),
    exists,
    read
  };
}

/**
 * The working tree at `root`: tracked files plus untracked files that are
 * not ignored, so a new file is checked before it is committed. Tracked
 * files deleted from the working tree are left out.
 */
export function treeContext(root: string): Context {
  const listed = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  )
    .split("\0")
    .filter(
      (file) =>
        file !== "" &&
        statSync(join(root, file), { throwIfNoEntry: false })?.isFile()
    );
  return contextOver(
    listed,
    (path) => existsSync(join(root, path)),
    (path) => readFileSync(join(root, path), "utf8")
  );
}

/** An in-memory tree, path to contents, for a check's self-test. */
export function memoryContext(tree: Record<string, string>): Context {
  const paths = Object.keys(tree);
  return contextOver(
    paths,
    (path) =>
      Object.hasOwn(tree, path) ||
      paths.some((file) => file.startsWith(`${path.replace(/\/$/, "")}/`)),
    (path) => {
      if (!Object.hasOwn(tree, path)) {
        throw new Error(`${path}: no such file in the self-test tree`);
      }
      return tree[path];
    }
  );
}
