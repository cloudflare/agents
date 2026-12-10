/**
 * The two kinds of `Context` a check runs against: the repository's working
 * tree, and an in-memory tree for a check's self-test.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "./types.ts";

/**
 * A glob as a regular expression over a repository-relative path.
 * `**` crosses folders, `*` and `?` stay within one, `{a,b}` and `[abc]`
 * work as in a shell. Dot folders and dot files match like any other
 * (`**\/wrangler.jsonc` finds `.github/x/wrangler.jsonc`). A glob is
 * anchored at the repository root: `*.md` matches only root files.
 */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      const atSegmentStart = i === 0 || glob[i - 1] === "/";
      if (atSegmentStart && glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      braces++;
      source += "(?:";
    } else if (char === "}" && braces > 0) {
      braces--;
      source += ")";
    } else if (char === "," && braces > 0) {
      source += "|";
    } else if (char === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) {
        source += "\\[";
      } else {
        const body = glob.slice(i + 1, end);
        source += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = end;
      }
    } else {
      source += char.replace(/[.+^$()|\\\]]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** JSON with `//` and block comments and trailing commas, as wrangler.jsonc and tsconfig.json allow. */
export function parseJsonc(text: string): unknown {
  // Pass 1: drop comments, leaving strings untouched.
  let withoutComments = "";
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === "\\" ? 2 : 1;
      }
      withoutComments += text.slice(i, end + 1);
      i = end + 1;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      withoutComments += char;
      i++;
    }
  }
  // Pass 2: drop commas that only whitespace separates from `}` or `]`.
  let json = "";
  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i];
    if (char === '"') {
      let end = i + 1;
      while (end < withoutComments.length && withoutComments[end] !== '"') {
        end += withoutComments[end] === "\\" ? 2 : 1;
      }
      json += withoutComments.slice(i, end + 1);
      i = end;
    } else if (
      char === "," &&
      /^\s*[}\]]/.test(withoutComments.slice(i + 1, i + 200))
    ) {
      continue;
    } else {
      json += char;
    }
  }
  return JSON.parse(json);
}

function contextOver(
  list: string[],
  exists: (path: string) => boolean,
  read: (path: string) => string
): Context {
  const sorted = [...new Set(list)].sort();
  return {
    files(...globs) {
      const patterns = globs.map(globToRegExp);
      return sorted.filter((file) =>
        patterns.some((pattern) => pattern.test(file))
      );
    },
    exists,
    read,
    readJsonc(path) {
      try {
        return parseJsonc(read(path));
      } catch (error) {
        throw new Error(`${path}: not valid JSON with comments (${error})`);
      }
    }
  };
}

/**
 * The working tree at `root`: tracked files plus untracked files that are
 * not ignored (`git ls-files --cached --others --exclude-standard`), so a new
 * file is checked before it is committed. Tracked files deleted from the
 * working tree are left out.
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
