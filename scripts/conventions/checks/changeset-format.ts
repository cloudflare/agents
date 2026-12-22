/**
 * Each changeset (`.changeset/*.md` other than its README) has front matter
 * that names workspace packages, one flush-left line each (Changesets parses
 * it as YAML, so mixed indentation fails the release), with a `patch`,
 * `minor` or `major` bump, and
 * a description of exactly one non-empty line: the docs carry the detail, and
 * the line links them when they add something. An empty changeset (front
 * matter with no packages, made by `changeset --empty`) may have no
 * description.
 */
import type { Check, Context, Violation } from "../types.ts";

// An unquoted name cannot start with @: YAML reserves it, so the release fails.
const RELEASE =
  /^(?:"([^"]+)"|'([^']+)'|([^\s"':@][^\s"':]*))\s*:\s+(patch|minor|major)\s*$/;

function workspacePackages(ctx: Context): Set<string> {
  const names = new Set<string>();
  // Not the root package.json: the root is not a package Changesets releases.
  for (const file of ctx.files("*/**/package.json")) {
    try {
      const { name } = JSON.parse(ctx.read(file)) as { name?: unknown };
      if (typeof name === "string") names.add(name);
    } catch {
      // A package.json that does not parse is not this check's concern.
    }
  }
  return names;
}

function run(ctx: Context): Violation[] {
  const changesets = ctx
    .files(".changeset/*.md")
    .filter((file) => file !== ".changeset/README.md");
  if (changesets.length === 0) return [];
  const packages = workspacePackages(ctx);
  const violations: Violation[] = [];
  for (const file of changesets) {
    const lines = ctx.read(file).replace(/\r\n/g, "\n").split("\n");
    const close = lines.indexOf("---", 1);
    if (lines[0] !== "---" || close === -1) {
      violations.push({
        file,
        line: 1,
        message:
          'Start a changeset with front matter: a "---" line, one "<package>": patch | minor | major line per package, and a closing "---" line.'
      });
      continue;
    }
    let releases = 0;
    const named = new Set<string>();
    for (let index = 1; index < close; index++) {
      if (lines[index].trim() === "") continue;
      const match = RELEASE.exec(lines[index]);
      const name = match && (match[1] ?? match[2] ?? match[3]);
      if (!name) {
        violations.push({
          file,
          line: index + 1,
          message: `Write each front matter line as "<package>": patch | minor | major (found ${JSON.stringify(lines[index])}).`
        });
      } else if (!packages.has(name)) {
        violations.push({
          file,
          line: index + 1,
          message: `${name} is not a package in this workspace: name a package by its package.json name.`
        });
      } else if (named.has(name)) {
        violations.push({
          file,
          line: index + 1,
          message: `${name} is named twice: give each package one line, with the largest bump it needs.`
        });
      } else {
        named.add(name);
        releases++;
      }
    }
    const body = lines
      .map((line, index) => ({ line, number: index + 1 }))
      .slice(close + 1)
      .filter(({ line }) => line.trim() !== "");
    const emptyChangeset = releases === 0 && body.length === 0;
    if (body.length !== 1 && !emptyChangeset) {
      violations.push({
        file,
        line: body[1]?.number ?? close + 1,
        message: `Keep the changeset description to a single line and link the docs for the rest (found ${body.length} non-empty lines).`
      });
    }
  }
  return violations;
}

const packageJson = '{ "name": "agents", "version": "0.0.0" }';

export default {
  name: "changeset-format",
  run,
  selfTest: {
    bad: {
      "package.json": '{ "name": "repo", "private": true }',
      "packages/agents/package.json": packageJson,
      ".changeset/two-paragraphs.md":
        '---\n"agents": minor\n---\n\nAdd `x()`.\n\nIt does many things, explained here.\n',
      ".changeset/no-description.md": '---\n"agents": patch\n---\n',
      ".changeset/unknown-package.md":
        '---\n"not-a-package": patch\n---\n\nFix it.\n',
      ".changeset/bad-bump.md": '---\n"agents": huge\n---\n\nFix it.\n',
      ".changeset/no-front-matter.md": "Fix it.\n",
      ".changeset/no-space.md": "---\nagents:patch\n---\n\nFix it.\n",
      ".changeset/indented.md":
        '---\n"agents": patch\n  "agents": minor\n---\n\nFix it.\n',
      ".changeset/root.md": '---\n"repo": patch\n---\n\nFix it.\n',
      ".changeset/twice.md":
        '---\n"agents": patch\n"agents": minor\n---\n\nFix it.\n'
    },
    good: {
      "packages/agents/package.json": packageJson,
      ".changeset/README.md": "# Changesets\n\nSeveral\n\nparagraphs.\n",
      ".changeset/one-line.md":
        '---\n"agents": minor\n---\n\nAdd `scheduleEvery()`. See [Schedule tasks](https://developers.cloudflare.com/agents/api-reference/schedule-tasks/).\n',
      ".changeset/unquoted.md": "---\nagents: patch\n---\n\nFix it.\n",
      ".changeset/empty.md": "---\n---\n"
    }
  }
} satisfies Check;
