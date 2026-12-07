/**
 * Every Wrangler configuration in the repository (`wrangler.jsonc` and
 * variants such as `wrangler.mock.jsonc`) is JSON with comments, and uses
 * the repository's compatibility date and the `nodejs_compat` flag, at the
 * top level and in any `env` that sets its own.
 *
 * When the repository moves to a new compatibility date, change
 * `COMPATIBILITY_DATE` here in the same commit as the configurations.
 */
import type { Check, Context, Violation } from "../types.ts";

const COMPATIBILITY_DATE = "2026-06-11";
const FLAG = "nodejs_compat";

type Settings = {
  compatibility_date?: unknown;
  compatibility_flags?: unknown;
  env?: Record<string, Settings>;
};

/**
 * The line of the `"<name>"` key, after the keys in `within` in order (an
 * env's own setting, not the top-level one), for the report only.
 */
function lineOf(
  text: string,
  name: string,
  within: string[]
): number | undefined {
  const lines = text.split("\n");
  let index = 0;
  for (const key of [...within, name]) {
    const found = lines.findIndex(
      (line, at) => at >= index && line.includes(`"${key}"`)
    );
    if (found === -1) return undefined;
    index = found;
  }
  return index + 1;
}

function checkSettings(
  file: string,
  text: string,
  settings: Settings,
  within: string[],
  required: boolean
): Violation[] {
  const prefix = within.map((key) => `${key}.`).join("");
  const violations: Violation[] = [];
  const date = settings.compatibility_date;
  if ((required || date !== undefined) && date !== COMPATIBILITY_DATE) {
    violations.push({
      file,
      line: lineOf(text, "compatibility_date", within),
      key: `${prefix}compatibility_date`,
      message: `Set ${prefix}compatibility_date to "${COMPATIBILITY_DATE}", the date every Wrangler configuration in this repository uses (found ${JSON.stringify(date)}).`
    });
  }
  const flags = settings.compatibility_flags;
  if (
    (required || flags !== undefined) &&
    !(Array.isArray(flags) && flags.includes(FLAG))
  ) {
    violations.push({
      file,
      line: lineOf(text, "compatibility_flags", within),
      key: `${prefix}${FLAG}`,
      message: `Add "${FLAG}" to ${prefix}compatibility_flags, as every Wrangler configuration in this repository has.`
    });
  }
  return violations;
}

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files(
    "**/wrangler.{jsonc,json,toml}",
    "**/wrangler.*.{jsonc,json,toml}"
  )) {
    if (!file.endsWith(".jsonc")) {
      violations.push({
        file,
        key: "format",
        message:
          "Write Wrangler configuration as wrangler.jsonc (JSON with comments), not .toml or .json."
      });
      continue;
    }
    const text = ctx.read(file);
    let settings: Settings;
    try {
      settings = ctx.readJsonc(file) as Settings;
    } catch (error) {
      violations.push({ file, key: "parse", message: String(error) });
      continue;
    }
    violations.push(...checkSettings(file, text, settings, [], true));
    for (const [name, env] of Object.entries(settings.env ?? {})) {
      violations.push(...checkSettings(file, text, env, ["env", name], false));
    }
  }
  return violations;
}

export default {
  name: "wrangler-config",
  rule: 'Use wrangler.jsonc, not .toml, for configuration; all wrangler configs use compatibility_date "2026-06-11" and compatibility_flags ["nodejs_compat"].',
  run,
  selfTest: {
    bad: {
      "guides/a/wrangler.toml": 'compatibility_date = "2026-06-11"\n',
      "guides/b/wrangler.json": "{}",
      "examples/c/wrangler.jsonc":
        '{\n  // old\n  "compatibility_date": "2026-01-28",\n  "compatibility_flags": ["nodejs_compat"],\n}\n',
      "examples/d/wrangler.jsonc": '{ "compatibility_date": "2026-06-11" }',
      "examples/e/wrangler.mock.jsonc":
        '{ "compatibility_date": "2026-06-11", "compatibility_flags": ["nodejs_compat"], "env": { "staging": { "compatibility_flags": [] } } }'
    },
    good: {
      "examples/c/wrangler.jsonc":
        '{\n  // current\n  "compatibility_date": "2026-06-11",\n  "compatibility_flags": ["nodejs_compat", "enable_request_signal"],\n  "env": { "staging": { "name": "x" } },\n}\n',
      "packages/a/e2e/wrangler.mock.jsonc":
        '{ "compatibility_date": "2026-06-11", "compatibility_flags": ["nodejs_compat"] }',
      "packages/a/src/wrangler-process.ts": "export {};"
    }
  }
} satisfies Check;
