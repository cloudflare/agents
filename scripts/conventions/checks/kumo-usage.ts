/**
 * How example UI code uses Kumo: dark mode comes from the `data-mode`
 * attribute (no `dark:` variants, which ignore it; use the Kumo semantic
 * tokens, which follow it), Kumo keeps its default theme (no `data-theme`,
 * no overridden `--kumo-*` properties), and Phosphor icons are imported by
 * their `*Icon` names. Raw Tailwind palette colours are not checked.
 *
 * The class rules cover every example that depends on @cloudflare/kumo:
 * `src/` and `index.html`. Baseline keys name what was found: the variant
 * (`dark:bg-black`), the theme (`data-theme:workers`) or the property
 * (`kumo-property:--kumo-base`). The icon rule covers every TypeScript file in
 * the repository except these checks, whose self-tests quote bad imports.
 */
import { exampleApps } from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

/** A `dark:` variant: `dark:bg-black`, `dark:[&_a]:underline`. */
const DARK_VARIANT = /(?<![\w-])dark:([\w[!&-][^\s"'`]*)/g;
/** `data-theme`, with the value of `data-theme="x"` or `setAttribute("data-theme", "x")` in group 1 or 2. */
const DATA_THEME =
  /\bdata-theme\b(?:\s*=\s*["'`]([^"'`]*)["'`]|["'`]\s*,\s*["'`]([^"'`]*)["'`])?/g;
const KUMO_PROPERTY = /^\s*(--(?:color-)?kumo-[\w-]+)\s*:/gm;
const SCRIPT = /\.[jt]sx?$/;

/**
 * Whether a `dark:` at `index` is an object key (`{dark:true}`, `{ a, dark:x }`)
 * in TypeScript or JavaScript rather than a Tailwind variant in a class list.
 */
function isObjectKey(file: string, text: string, index: number): boolean {
  if (!SCRIPT.test(file)) return false;
  const before = text.slice(0, index).trimEnd();
  return before.endsWith("{") || before.endsWith(",");
}

/** Non-icon exports of @phosphor-icons/react. */
const PHOSPHOR_NON_ICONS = new Set([
  "IconContext",
  "IconBase",
  "IconProps",
  "IconWeight"
]);
const PHOSPHOR_IMPORT =
  /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@phosphor-icons\/react(?:\/[^"']*)?["']/g;

function checkClasses(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const app of exampleApps(ctx)) {
    if (!Object.hasOwn(app.dependencies, "@cloudflare/kumo")) continue;
    const files = ctx.files(
      `${app.dir}/index.html`,
      `${app.dir}/src/**/*.{ts,tsx,js,jsx,css,html}`
    );
    for (const file of files) {
      const text = ctx.read(file);
      const seen = new Set<string>();
      for (const match of text.matchAll(DARK_VARIANT)) {
        if (isObjectKey(file, text, match.index)) continue;
        const key = `dark:${match[1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          file,
          line: text.slice(0, match.index).split("\n").length,
          key,
          message: `Remove dark:${match[1]}: Kumo switches dark mode with the data-mode attribute on <html>, which dark: variants ignore, so use one Kumo semantic token that covers both modes (text-kumo-danger, bg-kumo-danger-tint, text-kumo-warning, bg-kumo-base and so on) instead of a light class and its dark: pair.`
        });
      }
      for (const match of text.matchAll(DATA_THEME)) {
        const value = match[1] ?? match[2];
        const key = value ? `data-theme:${value}` : "data-theme";
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          file,
          line: text.slice(0, match.index).split("\n").length,
          key,
          message:
            "Remove data-theme: examples use Kumo's default theme, with no custom theme."
        });
      }
      if (!file.endsWith(".css")) continue;
      for (const match of text.matchAll(KUMO_PROPERTY)) {
        const key = `kumo-property:${match[1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          file,
          line: text
            .slice(0, match.index + match[0].indexOf(match[1]))
            .split("\n").length,
          key,
          message: `Do not set ${match[1]}: examples use Kumo's default theme, with no overridden Kumo properties.`
        });
      }
    }
  }
  return violations;
}

function checkPhosphorNames(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files("**/*.{ts,tsx}")) {
    // The conventions checks quote bad imports in their self-tests.
    if (file.startsWith("scripts/conventions/")) continue;
    const text = ctx.read(file);
    if (!text.includes("@phosphor-icons/react")) continue;
    for (const match of text.matchAll(PHOSPHOR_IMPORT)) {
      for (const specifier of match[1].split(",")) {
        const name = specifier
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)[0];
        if (!name || name.endsWith("Icon") || PHOSPHOR_NON_ICONS.has(name)) {
          continue;
        }
        violations.push({
          file,
          line: text.slice(0, match.index).split("\n").length,
          key: `phosphor:${name}`,
          message: `Import ${name}Icon from @phosphor-icons/react, not ${name}: the names without the Icon suffix are deprecated.`
        });
      }
    }
  }
  return violations;
}

function run(ctx: Context): Violation[] {
  return [...checkClasses(ctx), ...checkPhosphorNames(ctx)];
}

const kumoPackage = '{ "dependencies": { "@cloudflare/kumo": "^2" } }';

export default {
  name: "kumo-usage",
  rule: "Use the data-mode attribute for dark mode, no dark: Tailwind variants (use Kumo semantic tokens that cover both modes); Kumo's default theme with no custom overrides; always use the *Icon suffixed Phosphor exports.",
  run,
  selfTest: {
    bad: {
      "examples/a/package.json": kumoPackage,
      "examples/a/src/client.tsx": `import { Info, XIcon } from "@phosphor-icons/react";
export const A = () => (
  <div className="bg-kumo-base dark:bg-kumo-elevated">
    <Info />
  </div>
);`,
      "examples/a/index.html": '<html data-theme="workers"></html>',
      "examples/a/src/styles.css":
        ":root {\n  --kumo-color-base: #fff;\n  --color-kumo-line: #000;\n}\n",
      "examples/a/src/theme.ts":
        'document.documentElement.setAttribute("data-theme", "dark");\nconst flags = { a: 1, dark:true };\nexport const c = `p-2 dark:bg-black`;\n',
      "site/b/src/icons.ts":
        'import {\n  type IconProps,\n  Trash as TrashGlyph\n} from "@phosphor-icons/react";'
    },
    good: {
      "examples/a/package.json": kumoPackage,
      "examples/a/src/client.tsx": `import { type IconProps, InfoIcon, XIcon as Close } from "@phosphor-icons/react";
const theme = { dark: "moon", light: "sun" };
const flags = {dark:true, light:false};
const more = { a: 1,
  dark:isDark };
// Raw palette colours are not checked.
export const A = () => (
  <div className="bg-kumo-base text-kumo-default border-kumo-line text-white bg-green-500/10">
    <InfoIcon />
  </div>
);`,
      "examples/a/index.html": '<html lang="en"></html>',
      "examples/a/src/styles.css":
        '@import "tailwindcss";\n.log { color: var(--kumo-default); }\n',
      // Not a Kumo example: the class rules do not apply.
      "examples/vue/package.json": '{ "dependencies": { "vue": "^3" } }',
      "examples/vue/src/App.vue": '<div class="bg-green-500 dark:bg-black" />'
    }
  }
} satisfies Check;
