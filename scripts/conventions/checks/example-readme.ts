/**
 * The scripts an example's or guide's README runs exist in its package.json:
 * people copy an example out of the repository and follow its README.
 *
 * A script command is `npm run <x>`, `pnpm run <x>`, `npm start` or
 * `npm test`, in the README's code spans and code fences. A command with a
 * flag that selects a package (`pnpm -w run build`, `pnpm run -r build`,
 * `npm run build --workspace agents`) runs somewhere else and is skipped.
 *
 * An app is a folder with a package.json at `examples/<name>`,
 * `examples/next/<name>`, `examples/next/harnesses/<name>`,
 * `examples/next/tools/<name>` or `guides/<name>` (the workspace globs in
 * pnpm-workspace.yaml). An app without a README is not checked.
 */
import { markdownCode } from "../markdown-links.ts";
import type { Check, Context, Violation } from "../types.ts";

const APPS = [
  "examples/*/package.json",
  "examples/next/*/package.json",
  "examples/next/harnesses/*/package.json",
  "examples/next/tools/*/package.json",
  "guides/*/package.json"
];

/** npm or pnpm, then the rest of the command up to code's end, a comment or `&&`. */
const COMMAND = /\b(npm|pnpm)\b([^`#&|;\n]*)/g;
/** Flags that select a package: npm's workspaces, pnpm's filter and directory. */
const PACKAGE_FLAG = /^(-w|-F|-C|--workspaces?|--filter|--dir|--prefix)(=|$)/;
/** Tokens before the script name that leave the command in this app. */
const PLAIN_FLAG = /^(--silent|-s|--)$/;

/** The script a command runs, or undefined when it runs none of this app's. */
function script(tool: string, rest: string): string | undefined {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  if (tokens.some((token) => PACKAGE_FLAG.test(token))) return undefined;
  const [sub, name] = tokens.filter((token) => !PLAIN_FLAG.test(token));
  // Any other flag there may select packages (-r) or allow a missing script
  // (--if-present).
  if (sub === "run" && name?.startsWith("-")) return undefined;
  if (sub === "run") return name?.replace(/^["']|[.,:)"']+$/g, "") || undefined;
  if (tool === "npm" && (sub === "start" || sub === "test")) return sub;
  return undefined;
}

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const manifest of ctx.files(...APPS)) {
    const dir = manifest.slice(0, -"/package.json".length);
    const file = `${dir}/README.md`;
    if (!ctx.exists(file)) continue;
    const pkg = JSON.parse(ctx.read(manifest)) as {
      scripts?: Record<string, string>;
    };
    const scripts = Object.keys(pkg.scripts ?? {});
    for (const { line, code } of markdownCode(ctx.read(file))) {
      for (const [command, tool, rest] of code.matchAll(COMMAND)) {
        const name = script(tool, rest);
        if (name === undefined || scripts.includes(name)) continue;
        violations.push({
          file,
          line,
          message: `"${command.trim()}" runs a script named ${name}, which ${manifest} does not have (its scripts: ${scripts.join(", ") || "none"}): name one of them, or add the script.`
        });
      }
    }
  }
  return violations;
}

export default {
  name: "example-readme",
  run,
  selfTest: {
    bad: {
      "examples/a/package.json": JSON.stringify({
        scripts: { start: "vite dev" }
      }),
      "examples/a/README.md": "# A\n\n```sh\nnpm install\nnpm run dev\n```\n",
      "guides/b/package.json": JSON.stringify({ scripts: { dev: "vite dev" } }),
      "guides/b/README.md": "# B\n\nRun `npm start`, then `pnpm run lint`.\n"
    },
    good: {
      "examples/a/package.json": JSON.stringify({
        scripts: { start: "vite dev", deploy: "vite build", test: "vitest" }
      }),
      "examples/a/README.md":
        '# A\n\n```sh\nnpm i && npm start  # from here\npnpm -w run build\npnpm run -r build\nnpm run "start"\nnpm run --silent deploy\nnpm run -- deploy\n```\n\nUse npm run to start it. Then `pnpm run deploy` or `npm test`. `pnpm --filter agents run test:x` and `npm run build --workspace=agents` run elsewhere.\n',
      "examples/b/package.json": JSON.stringify({ scripts: {} }),
      "examples/b/README.md":
        "# B\n\nThe pnpm workspace builds it: `pnpm install`.\n"
    }
  }
} satisfies Check;
