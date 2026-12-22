/**
 * Every example's and guide's README runs only scripts its package.json has,
 * and says how to start the app.
 *
 * A script command is `npm run <x>` (or `npm run-script <x>`), `npm start`,
 * `npm test`, `npm stop`, `npm restart`, `pnpm run <x>`, or `pnpm <x>` when
 * `<x>` is not one of pnpm's own commands (`pnpm install`, `pnpm exec`, …).
 * Each one in the README must name a script in the app's package.json
 * `scripts`, and when the app has a `start` or `dev` script, at least one
 * command must run it. npm and pnpm both count: most people install an
 * example they copied out of the repository with npm.
 *
 * Commands are read from inline code and from shell code fences (no
 * language, `sh`, `bash`, `shell`, `console`, `zsh`). A command with a flag
 * before its subcommand runs in another package and is not checked: that
 * is how a README names another package's script (`pnpm -w run build` at
 * the repository root, `pnpm --filter agents run test`). So does a
 * package-selecting flag after it (`npm run build --workspace agents`,
 * `pnpm run test --filter agents`), up to a `--` that passes the rest to
 * the script, unless the flag names the app's own package. `pnpm deploy` is
 * pnpm's own command (it copies a workspace package to a folder), not the
 * deploy script, so it fails too.
 *
 * Baseline keys: `script:<name>` (the README runs a script the package.json
 * lacks), `pnpm-deploy` and `start` (no command starts the app). A missing
 * README is `example-files`'s violation.
 */
import { exampleApps } from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

/** pnpm's own commands, which `pnpm <x>` runs instead of a script named `<x>`. */
const PNPM_COMMANDS = new Set([
  "add",
  "approve-builds",
  "audit",
  "bin",
  "cache",
  "cat-file",
  "cat-index",
  "config",
  "create",
  "dedupe",
  "deploy",
  "dlx",
  "doctor",
  "env",
  "exec",
  "fetch",
  "help",
  "i",
  "ignored-builds",
  "import",
  "init",
  "install",
  "install-test",
  "link",
  "list",
  "licenses",
  "ln",
  "ls",
  "outdated",
  "pack",
  "patch",
  "patch-commit",
  "patch-remove",
  "prune",
  "publish",
  "rebuild",
  "remove",
  "rm",
  "root",
  "run",
  "self-update",
  "setup",
  "store",
  "uninstall",
  "unlink",
  "up",
  "update",
  "upgrade",
  "why"
]);

/** npm's subcommands that run a script of the same name (`t` and `tst` are `test`). */
const NPM_SCRIPT_SHORTCUTS: Record<string, string> = {
  start: "start",
  stop: "stop",
  restart: "restart",
  test: "test",
  t: "test",
  tst: "test"
};

const SHELL_FENCES = new Set(["", "sh", "bash", "shell", "console", "zsh"]);
const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const INLINE_CODE = /(`+)([\s\S]*?)\1/g;

/** The README's code a reader is told to run: shell fence lines and inline code spans. */
function codeSegments(text: string): { line: number; code: string }[] {
  const segments: { line: number; code: string }[] = [];
  let open: { char: string; length: number; shell: boolean } | undefined;
  text.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const fence = FENCE.exec(raw);
    if (open) {
      if (
        fence &&
        fence[1][0] === open.char &&
        fence[1].length >= open.length &&
        fence[2] === ""
      ) {
        open = undefined;
      } else if (open.shell) {
        segments.push({ line, code: raw });
      }
      return;
    }
    if (fence) {
      open = {
        char: fence[1][0],
        length: fence[1].length,
        shell: SHELL_FENCES.has(fence[2].toLowerCase())
      };
      return;
    }
    for (const match of raw.matchAll(INLINE_CODE)) {
      segments.push({ line, code: match[2] });
    }
  });
  return segments;
}

/** Flags that select a package: npm's workspaces, pnpm's filter and directory. */
const PACKAGE_FLAG =
  /^(-w|-F|-C|--workspaces?|--filter|--dir|--prefix)(?:=(.*))?$/;

/**
 * Whether a command's flags send it to a package other than `self`, up to a
 * `--` that passes the rest to the script. `npm run start -w <self>` runs
 * the app's own script.
 */
function runsElsewhere(flags: string[], self: string | undefined): boolean {
  const end = flags.indexOf("--");
  const own = end === -1 ? flags : flags.slice(0, end);
  return own.some((token, index) => {
    const flag = PACKAGE_FLAG.exec(token);
    if (!flag) return false;
    const value = flag[2] ?? own[index + 1];
    return value === undefined || value !== self;
  });
}

type Command =
  | { kind: "script"; tool: string; script: string; text: string }
  | { kind: "pnpm-deploy"; text: string };

/** The script commands in a piece of shell code. */
function commands(code: string, self: string | undefined): Command[] {
  const found: Command[] = [];
  for (const piece of code.split(/&&|\|\||[;|\n]/)) {
    const tokens = piece.trim().split(/\s+/).filter(Boolean);
    // After a prompt, environment variables or a wrapper: `$ X=1 pnpm dev`.
    const at = tokens.findIndex((token) => token === "npm" || token === "pnpm");
    if (at === -1) continue;
    const tool = tokens[at];
    const sub = tokens[at + 1];
    if (!sub || sub.startsWith("-")) continue;
    if (runsElsewhere(tokens.slice(at + 2), self)) continue;
    const text = tokens.slice(at, at + 3).join(" ");
    if (sub === "run" || (tool === "npm" && sub === "run-script")) {
      const script = tokens[at + 2];
      if (script && !script.startsWith("-")) {
        found.push({ kind: "script", tool, script, text });
      }
    } else if (tool === "npm") {
      const script = NPM_SCRIPT_SHORTCUTS[sub];
      if (script) {
        found.push({ kind: "script", tool, script, text: `npm ${sub}` });
      }
    } else if (sub === "deploy") {
      found.push({ kind: "pnpm-deploy", text: "pnpm deploy" });
    } else if (!PNPM_COMMANDS.has(sub)) {
      found.push({ kind: "script", tool, script: sub, text: `pnpm ${sub}` });
    }
  }
  return found;
}

function packageName(ctx: Context, dir: string): string | undefined {
  try {
    const { name } = JSON.parse(ctx.read(`${dir}/package.json`)) as {
      name?: unknown;
    };
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const app of exampleApps(ctx)) {
    const file = `${app.dir}/README.md`;
    if (!ctx.exists(file)) continue;
    const scripts = Object.keys(app.scripts);
    const self = packageName(ctx, app.dir);
    const seen = new Set<string>();
    let starts = false;
    for (const { line, code } of codeSegments(ctx.read(file))) {
      for (const command of commands(code, self)) {
        if (command.kind === "pnpm-deploy") {
          if (seen.has("pnpm-deploy")) continue;
          seen.add("pnpm-deploy");
          violations.push({
            file,
            line,
            key: "pnpm-deploy",
            message: `Write "pnpm run deploy", not "pnpm deploy": pnpm deploy is pnpm's own command, which copies a workspace package to a folder, and does not run the deploy script.`
          });
          continue;
        }
        if (command.script === "start" || command.script === "dev") {
          starts ||= scripts.includes(command.script);
        }
        if (scripts.includes(command.script)) continue;
        const key = `script:${command.script}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          file,
          line,
          key,
          message: `"${command.text}" runs a script named ${command.script}, which ${app.dir}/package.json does not have (its scripts: ${scripts.join(", ") || "none"}): name one of them, or add the script.`
        });
      }
    }
    const start = ["start", "dev"].filter((name) => scripts.includes(name));
    if (start.length > 0 && !starts) {
      violations.push({
        file,
        key: "start",
        message: `Say how to start the app in README.md, with its ${start.join(" or ")} script (for example "npm run ${start[0]}" or "pnpm run ${start[0]}").`
      });
    }
  }
  return violations;
}

export default {
  name: "example-readme",
  rule: "Every command an example's README tells you to run (npm run <x>, pnpm run <x>, npm start, pnpm <x>) runs a script that example's package.json has, and the README says how to start the example.",
  run,
  selfTest: {
    bad: {
      // A script the package lacks, and pnpm's own deploy command.
      "examples/a/package.json": JSON.stringify({
        scripts: { start: "vite dev", deploy: "vite build && wrangler deploy" }
      }),
      "examples/a/README.md":
        "# A\n\n```sh\nnpm install\nnpm run dev\n```\n\nDeploy with `pnpm deploy`.\n",
      // No command starts it.
      "examples/b/package.json": JSON.stringify({
        scripts: { dev: "wrangler dev" }
      }),
      "examples/b/README.md": "# B\n\n```bash\npnpm install\n```\n",
      // Its own package, selected by name, lacks the script.
      "examples/e/package.json": JSON.stringify({
        name: "e",
        scripts: { start: "vite dev" }
      }),
      "examples/e/README.md":
        "# E\n\n```sh\nnpm start --workspace=e && npm run dev -w e\n```\n",
      // A guide is checked too.
      "guides/c/package.json": JSON.stringify({
        scripts: { start: "vite dev" }
      }),
      "guides/c/README.md":
        "# C\n\n```console\n$ npm start && pnpm types && npm run lint -- --workspace x\n```\n"
    },
    good: {
      "examples/a/package.json": JSON.stringify({
        scripts: {
          start: "vite dev",
          deploy: "vite build && wrangler deploy",
          test: "vitest"
        }
      }),
      "examples/a/README.md":
        '# A\n\n```sh\nnpm i && npm start\n```\n\nThen `pnpm run deploy`, or `npm test`.\n\nThe pnpm workspace builds it. `pnpm --filter agents build` builds the package.\n\n```json\n{ "scripts": { "x": "npm run build" } }\n```\n',
      "examples/b/package.json": JSON.stringify({
        scripts: { dev: "wrangler dev", types: "wrangler types" }
      }),
      "examples/b/README.md":
        "# B\n\n```bash\npnpm install\npnpm -w run build\nCLOUDFLARE_ACCOUNT_ID=<account id> pnpm dev\npnpm types\npnpm exec wrangler login\n```\n",
      // No start or dev script: nothing to start.
      "examples/c/package.json": JSON.stringify({
        scripts: { test: "vitest" }
      }),
      // Its own package, selected by name, still has to have the script.
      "examples/d/package.json": JSON.stringify({
        name: "d",
        scripts: { start: "vite dev" }
      }),
      "examples/d/README.md": "# D\n\n```sh\nnpm run start -w d\n```\n",
      "examples/c/README.md":
        "# C\n\nRun `npm run test`. From the repository root, `npm run build --workspace agents`, `npm run build --workspace=@cloudflare/codemode` or `pnpm run build --filter agents`.\n"
    }
  }
} satisfies Check;
