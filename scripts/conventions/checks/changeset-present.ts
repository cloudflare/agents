/**
 * A change to the code of a published package comes with a changeset: when a
 * file under `packages/<name>/src/` or `voice-providers/<name>/src/` that is
 * neither a test nor Markdown differs from the base, a changeset added since
 * the base (`.changeset/*.md`) must name the package. An empty
 * changeset (front matter with no packages, `pnpm exec changeset --empty`)
 * says the change needs no release note and covers every package.
 *
 * The base is the merge base of `HEAD` with `origin/main`, or with the
 * maintenance branch a CI run's pull request targets (`release/**`): that
 * branch has already released changes, and dropped their changesets, since it
 * left main. It is `HEAD` when that branch is not there (a shallow CI
 * checkout). Uncommitted and untracked files count as changed. A published
 * package is one in those two folders whose package.json is not
 * `"private": true`.
 *
 * An in-memory tree (the self-test) has no git history: every file in it
 * counts as changed and every changeset in it as added.
 */
import { execFileSync } from "node:child_process";
import { posix, resolve } from "node:path";
import type { Check, Context, Violation } from "../types.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const SOURCE = /^((?:packages|voice-providers)\/[^/]+)\/src\//;
const RELEASE = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s"':]+))\s*:/;

/**
 * Tests: files in a `test/`, `tests/`, `__tests__/`, `tests-d/` or
 * `<name>-tests/` folder, `*.test.*`, `*.spec.*` and `*.test-d.ts` files,
 * and vitest configuration.
 */
const TEST_FILE =
  /(^|\/)(tests?|__tests__|tests-d|[^/]+-tests)\/|\.(test|spec|test-d)\.[cm]?[jt]sx?$|(^|\/)vitest\.(config|workspace)(\.[^/]+)?\.[cm]?[jt]s$/;

function git(...args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024
    });
  } catch {
    return undefined;
  }
}

function paths(output: string | undefined): string[] {
  return (output ?? "").split("\0").filter((path) => path !== "");
}

/**
 * Files changed since the base, changesets added since it, and the base in
 * words for the message.
 */
function changes(ctx: Context): {
  changed: string[];
  added: string[];
  base: string;
} {
  if (!ctx.exists(".git")) {
    const all = ctx.files();
    return {
      changed: all,
      added: ctx.files(".changeset/*.md"),
      base: "an empty tree (no git history)"
    };
  }
  // Only a release branch: a stacked pull request targets another pull
  // request's branch, and its changeset may be in that one.
  const target = process.env.GITHUB_BASE_REF ?? "";
  const branch = target.startsWith("release/")
    ? `origin/${target}`
    : "origin/main";
  const mergeBase =
    git("rev-parse", "--verify", "--quiet", branch) &&
    git("merge-base", "HEAD", branch)?.trim();
  const base = mergeBase || "HEAD";
  const described = mergeBase
    ? `${branch} (merge base ${mergeBase.slice(0, 9)})`
    : `HEAD, because there is no ${branch} or no merge base with it`;
  const untracked = paths(
    git("ls-files", "--others", "--exclude-standard", "-z")
  );
  const changed = [
    ...paths(git("diff", "--name-only", "--no-renames", "-z", base)),
    ...untracked
  ];
  const added = [
    ...paths(
      git(
        "diff",
        "--name-only",
        "--no-renames",
        "--diff-filter=A",
        "-z",
        base,
        "--",
        ".changeset"
      )
    ),
    ...untracked
  ].filter((path) => /^\.changeset\/[^/]+\.md$/.test(path));
  return { changed, added, base: described };
}

/** The packages a changeset names, or "empty" for one that names none. */
function namedPackages(text: string): Set<string> | "empty" | undefined {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const close = lines.indexOf("---", 1);
  if (lines[0] !== "---" || close === -1) return undefined;
  const names = new Set<string>();
  for (const line of lines.slice(1, close)) {
    const match = RELEASE.exec(line);
    const name = match && (match[1] ?? match[2] ?? match[3]);
    if (name) names.add(name);
  }
  return names.size === 0 ? "empty" : names;
}

function run(ctx: Context): Violation[] {
  const published = new Map<string, string>();
  for (const file of ctx.files(
    "packages/*/package.json",
    "voice-providers/*/package.json"
  )) {
    const manifest = JSON.parse(ctx.read(file)) as {
      name?: unknown;
      private?: unknown;
    };
    if (typeof manifest.name === "string" && manifest.private !== true) {
      published.set(posix.dirname(file), manifest.name);
    }
  }

  const { changed, added, base } = changes(ctx);
  const changedByPackage = new Map<string, string[]>();
  for (const file of [...new Set(changed)].sort()) {
    const folder = SOURCE.exec(file)?.[1];
    const name = folder && published.get(folder);
    if (!name || TEST_FILE.test(file) || file.endsWith(".md")) continue;
    changedByPackage.set(name, [...(changedByPackage.get(name) ?? []), file]);
  }
  if (changedByPackage.size === 0) return [];

  const covered = new Set<string>();
  for (const file of new Set(added)) {
    if (file === ".changeset/README.md" || !ctx.exists(file)) continue;
    const names = namedPackages(ctx.read(file));
    if (names === "empty") return [];
    for (const name of names ?? []) covered.add(name);
  }

  const violations: Violation[] = [];
  for (const [name, files] of changedByPackage) {
    if (covered.has(name)) continue;
    const others = files.length > 1 ? ` and ${files.length - 1} more` : "";
    violations.push({
      file: files[0],
      message: `This file${others} of the published package ${name} changed, but no changeset added since the base names "${name}": run "pnpm exec changeset" and describe the change in one line, or, if users see no change, add an empty changeset with "pnpm exec changeset --empty". Compared with ${base}; if that branch is behind, run "git fetch origin" and check again.`
    });
  }
  return violations;
}

export default {
  name: "changeset-present",
  run,
  selfTest: {
    bad: {
      "packages/agents/package.json": '{ "name": "agents" }',
      "packages/agents/src/index.ts": "export {};",
      "packages/think/package.json": '{ "name": "@cloudflare/think" }',
      "packages/think/src/think.ts": "export {};",
      ".changeset/think.md":
        '---\n"@cloudflare/think": patch\n---\n\nFix a bug.\n'
    },
    good: {
      "packages/agents/package.json": '{ "name": "agents" }',
      "packages/agents/src/index.ts": "export {};",
      "packages/agents/src/tests/a.test.ts": "export {};",
      "packages/fake/package.json": '{ "name": "fake", "private": true }',
      "packages/fake/src/index.ts": "export {};",
      "packages/think/package.json": '{ "name": "@cloudflare/think" }',
      "packages/think/src/tests/b.test.ts": "export {};",
      "packages/think/src/docs/notes.md": "# Notes\n",
      "examples/a/src/server.ts": "export {};",
      ".changeset/agents.md": "---\n'agents': minor\n---\n\nAdd a thing.\n"
    }
  }
} satisfies Check;
