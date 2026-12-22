/**
 * Every user doc lives in the docs folder of the package it documents,
 * `docs/<unscoped package name>/` for a package under `packages/` (`agents`
 * for `agents`, `think` for `@cloudflare/think`), and that folder's
 * `index.md` links it. Only `docs/index.md` and `docs/AGENTS.md` sit at the
 * top of `docs/`.
 *
 * A folder in `FORMER_PACKAGE_FOLDERS` is exempt, with its reason.
 *
 * Baseline keys: `folder` (the doc is not in a package's folder) and
 * `index` (its folder's index.md does not link it).
 */
import { posix } from "node:path";
import { readMarkdown } from "../markdown-lines.ts";
import type { Check, Context, Violation } from "../types.ts";

const TOP_LEVEL = ["docs/AGENTS.md", "docs/index.md"];

function packageFolders(ctx: Context): Set<string> {
  const names = new Set<string>();
  for (const file of ctx.files("packages/*/package.json")) {
    try {
      const { name, files } = ctx.readJsonc(file) as {
        name?: unknown;
        files?: unknown;
      };
      // Only a package that publishes a docs folder ships these docs.
      if (
        typeof name === "string" &&
        Array.isArray(files) &&
        files.includes("docs")
      ) {
        names.add(name.replace(/^@[^/]+\//, ""));
      }
    } catch {
      // A package.json that does not parse is not this check's concern.
    }
  }
  return names;
}

/** The files a folder's index.md links, as repository paths. */
function linkedFrom(ctx: Context, index: string): Set<string> {
  const linked = new Set<string>();
  for (const { target } of readMarkdown(ctx.read(index)).links) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) {
      continue;
    }
    const path = target.replace(/[?#].*$/, "");
    linked.add(posix.normalize(posix.join(posix.dirname(index), path)));
  }
  return linked;
}

/**
 * Docs folders of packages that have left `packages/`, each with the reason
 * its docs stay where they are.
 */
const FORMER_PACKAGE_FOLDERS: Record<string, string> = {
  "docs/shell":
    "@cloudflare/shell is deprecated and no longer in this repository; its guide for migrating to @cloudflare/computer stays where docs/index.md and the Think docs link it"
};

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  const packages = packageFolders(ctx);
  const indexes = new Map<string, Set<string>>();
  for (const file of ctx.files("docs/**/*.md")) {
    if (TOP_LEVEL.includes(file)) continue;
    if (
      Object.keys(FORMER_PACKAGE_FOLDERS).some((folder) =>
        file.startsWith(`${folder}/`)
      )
    ) {
      continue;
    }
    const parts = file.split("/");
    if (parts.length < 3 || !packages.has(parts[1])) {
      violations.push({
        file,
        key: "folder",
        message: `Move this doc into docs/<package>/, the folder of the package it documents, named by the package's unscoped name (${[...packages].sort().join(", ")}): each package's build ships only its own docs folder, and only these packages publish one.`
      });
    }
    // The package's own index.md; an index.md further down is a page too.
    if (parts.length < 3 || (parts.length === 3 && parts[2] === "index.md")) {
      continue;
    }
    const index = `docs/${parts[1]}/index.md`;
    if (!ctx.exists(index)) {
      violations.push({
        file,
        key: "index",
        message: `Add ${index}, linking this doc: every package docs folder has an index.md that lists its pages.`
      });
      continue;
    }
    if (!indexes.has(index)) indexes.set(index, linkedFrom(ctx, index));
    if (!indexes.get(index)?.has(file)) {
      violations.push({
        file,
        key: "index",
        message: `Link this doc from ${index} (as ./${posix.relative(`docs/${parts[1]}`, file)}): every page of a package's docs is listed in its index.md.`
      });
    }
  }
  return violations;
}

const AGENTS_PACKAGE = '{ "name": "agents", "files": ["dist", "docs"] }';
const THINK_PACKAGE =
  '{ "name": "@cloudflare/think", "files": ["dist", "docs"] }';

export default {
  name: "docs-layout",
  rule: "Write a new doc in the directory owned by its package (docs/<unscoped package name>/), and add it to that package's index.md.",
  run,
  selfTest: {
    bad: {
      "packages/agents/package.json": AGENTS_PACKAGE,
      "packages/think/package.json": THINK_PACKAGE,
      "docs/agents/index.md": "# Agents\n\n- [State](./state.md)\n",
      "docs/agents/state.md": "# State\n",
      "docs/agents/email.md": "# Email\n",
      "docs/experimental/webmcp.md": "# WebMCP\n",
      "docs/stray.md": "# Stray\n",
      // A section index below the package's index.md, not listed there.
      "docs/agents/harnesses/index.md": "# Harnesses\n",
      // A package that publishes no docs folder.
      "packages/ai-chat/package.json":
        '{ "name": "@cloudflare/ai-chat", "files": ["dist"] }',
      "docs/ai-chat/index.md": "# AI Chat\n"
    },
    good: {
      "packages/agents/package.json": AGENTS_PACKAGE,
      "packages/think/package.json": THINK_PACKAGE,
      "docs/index.md": "- [agents](./agents/index.md)\n",
      "docs/AGENTS.md": "# AGENTS.md\n",
      "docs/agents/index.md":
        "# Agents\n\n- [State](./state.md#sync)\n- [pi](harnesses/pi.md)\n",
      "docs/agents/state.md": "# State\n",
      "docs/agents/harnesses/pi.md": "# pi\n",
      "docs/think/index.md": "# Think\n\n[Tools](tools.md)\n",
      "docs/think/tools.md": "# Tools\n",
      // A former package's folder, exempt by name.
      "docs/shell/migrating-to-computer.md": "# Migrating\n"
    }
  }
} satisfies Check;
