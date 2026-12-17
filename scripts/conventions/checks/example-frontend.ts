/**
 * The shell of every full-stack example's frontend: index.html links the
 * favicon and, in React examples, runs the theme script; src/styles.css
 * imports Tailwind and Kumo and sources Kumo from the example's own
 * node_modules; the UI renders PoweredByCloudflare and a dark mode toggle.
 *
 * Framework examples (no React) are held only to the favicon link: the rest
 * is built on Kumo, which they must not install. Guides are not held to
 * these rules.
 */
import {
  type ExampleApp,
  exampleApps,
  importedModules,
  lineOf,
  MODEL_EXAMPLE,
  sourceFiles
} from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

const FAVICON_LINK =
  /<link\b(?=[^>]*\brel=["']icon["'])(?=[^>]*\bhref=["']\/favicon\.ico["'])[^>]*>/;
const THEME_READ = /localStorage\.getItem\(\s*["']theme["']\s*\)/;
const SETS_DATA_MODE = /setAttribute\(\s*["']data-mode["']/;

const STYLES_RULES: [key: string, pattern: RegExp, line: string][] = [
  [
    "styles:tailwind",
    /@import\s+["']tailwindcss["']/,
    '@import "tailwindcss";'
  ],
  [
    "styles:kumo",
    /@import\s+["']@cloudflare\/kumo\/styles\/tailwind["']/,
    '@import "@cloudflare/kumo/styles/tailwind";'
  ],
  [
    "styles:kumo-source",
    /@source\s+["']\.\.\/node_modules\/@cloudflare\/kumo\/dist\/\*\*\/\*\.\{js,jsx,ts,tsx\}["']/,
    '@source "../node_modules/@cloudflare/kumo/dist/**/*.{js,jsx,ts,tsx}";'
  ]
];

function checkIndexHtml(ctx: Context, app: ExampleApp): Violation[] {
  const file = `${app.dir}/index.html`;
  if (!ctx.exists(file)) return []; // example-files reports the missing file.
  const text = ctx.read(file);
  const violations: Violation[] = [];
  if (!FAVICON_LINK.test(text)) {
    violations.push({
      file,
      key: "favicon-link",
      message:
        'Add <link rel="icon" href="/favicon.ico" /> to the <head> of index.html, for the Cloudflare favicon in public/favicon.ico.'
    });
  }
  if (app.react && !(THEME_READ.test(text) && /data-mode/.test(text))) {
    violations.push({
      file,
      key: "theme-script",
      message: `Add the theme script to the <head> of index.html (copy it from ${MODEL_EXAMPLE}/index.html): it reads localStorage.getItem("theme") and sets data-mode on <html> before the app loads, so the page does not flash the wrong theme.`
    });
  }
  return violations;
}

function checkStyles(ctx: Context, app: ExampleApp): Violation[] {
  const file = `${app.dir}/src/styles.css`;
  if (!ctx.exists(file)) return []; // example-files reports the missing file.
  const text = ctx.read(file);
  const violations: Violation[] = [];
  for (const [key, pattern, line] of STYLES_RULES) {
    if (pattern.test(text)) continue;
    violations.push({
      file,
      key,
      message: `Add ${line} to src/styles.css: every React example styles Kumo with Tailwind, and Tailwind skips node_modules unless Kumo is sourced (see ${MODEL_EXAMPLE}/src/styles.css).`
    });
  }
  for (const match of text.matchAll(
    /@source\s+["'](\.\.\/\.\.\/[^"']*)["']/g
  )) {
    violations.push({
      file,
      line: lineOf(text, match[0]),
      key: "styles:source-path",
      message: `Point @source at the example's own node_modules ("../node_modules/…", relative to src/styles.css), not ${match[1]}: the example must still build when copied out of the repository and installed on its own.`
    });
  }
  return violations;
}

function checkUi(ctx: Context, app: ExampleApp): Violation[] {
  const sources = sourceFiles(ctx, app, "ts,tsx,js,jsx").map((file) => ({
    file,
    text: ctx.read(file)
  }));
  const some = (test: (text: string) => boolean) =>
    sources.some(({ text }) => test(text));
  const file = ctx.exists(`${app.dir}/src/client.tsx`)
    ? `${app.dir}/src/client.tsx`
    : `${app.dir}/src`;
  const violations: Violation[] = [];
  if (!some((text) => /<PoweredByCloudflare\b/.test(text))) {
    violations.push({
      file,
      key: "powered-by-cloudflare",
      message:
        "Render <PoweredByCloudflare /> from @cloudflare/kumo in the page footer: every full-stack example carries the Cloudflare attribution badge."
    });
  }
  const toggle: [string, (text: string) => boolean][] = [
    [
      'sets data-mode on <html> (setAttribute("data-mode", mode))',
      (text) => SETS_DATA_MODE.test(text)
    ],
    [
      'saves the choice (localStorage.setItem("theme", mode))',
      (text) => /localStorage\.setItem\(\s*["']theme["']/.test(text)
    ],
    [
      "keeps the mode in useState and applies it in useEffect",
      (text) => /\buseState\b/.test(text) && /\buseEffect\b/.test(text)
    ],
    [
      "is a Kumo Button",
      (text) =>
        importedModules(text).has("@cloudflare/kumo") && /<Button\b/.test(text)
    ],
    ["shows SunIcon / MoonIcon", (text) => /\b(SunIcon|MoonIcon)\b/.test(text)]
  ];
  const missing = toggle
    .filter(([, test]) => !some(test))
    .map(([what]) => what);
  if (missing.length > 0) {
    violations.push({
      file,
      key: "mode-toggle",
      message: `Add a dark mode toggle to the UI, inlined in the example (copy ModeToggle from ${MODEL_EXAMPLE}/src/client.tsx); nothing in src/ yet ${missing.join(", ")}.`
    });
  }
  return violations;
}

function run(ctx: Context): Violation[] {
  return exampleApps(ctx)
    .filter((app) => app.fullStack && !app.guide)
    .flatMap((app) => [
      ...checkIndexHtml(ctx, app),
      ...(app.react ? checkStyles(ctx, app) : []),
      ...(app.react ? checkUi(ctx, app) : [])
    ]);
}

const goodIndex = `<!doctype html>
<html lang="en">
  <head>
    <link rel="icon" href="/favicon.ico" />
    <script>
      (() => {
        const mode = localStorage.getItem("theme") || "light";
        document.documentElement.setAttribute("data-mode", mode);
      })();
    </script>
  </head>
</html>`;
const goodStyles = `@import "tailwindcss";
@import "@cloudflare/kumo/styles/tailwind";
@source "../node_modules/@cloudflare/kumo/dist/**/*.{js,jsx,ts,tsx}";
`;
const goodClient = `import { Button, PoweredByCloudflare } from "@cloudflare/kumo";
import { MoonIcon, SunIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

function ModeToggle() {
  const [mode, setMode] = useState(() => localStorage.getItem("theme") || "light");
  useEffect(() => {
    document.documentElement.setAttribute("data-mode", mode);
    localStorage.setItem("theme", mode);
  }, [mode]);
  return (
    <Button onClick={() => setMode(mode === "light" ? "dark" : "light")}>
      {mode === "light" ? <MoonIcon /> : <SunIcon />}
    </Button>
  );
}

export const Footer = () => <PoweredByCloudflare />;
`;

export default {
  name: "example-frontend",
  rule: "index.html includes the theme flash prevention script and the favicon; src/styles.css imports tailwindcss and @cloudflare/kumo/styles/tailwind and sources ../node_modules/@cloudflare/kumo; every full-stack example includes PoweredByCloudflare and an inline ModeToggle (useState/useEffect + localStorage + Kumo Button with sun/moon icons).",
  run,
  selfTest: {
    bad: {
      "examples/a/package.json": '{ "dependencies": { "react": "^19" } }',
      "examples/a/index.html":
        '<html><head><link rel="icon" href="/favicon.svg" /></head></html>',
      "examples/a/src/styles.css":
        '@import "tailwindcss";\n@source "../../../node_modules/@cloudflare/kumo/dist/**/*.{js,jsx,ts,tsx}";\n',
      "examples/a/src/client.tsx":
        'import { Button } from "@cloudflare/kumo";\nexport const App = () => <Button>Hi</Button>;',
      // A framework example still links the favicon.
      "examples/vue/package.json": '{ "dependencies": { "vue": "^3" } }',
      "examples/vue/index.html": "<html><head></head></html>"
    },
    good: {
      "examples/a/package.json": '{ "dependencies": { "react": "^19" } }',
      "examples/a/index.html": goodIndex,
      "examples/a/src/styles.css": goodStyles,
      "examples/a/src/client.tsx": goodClient,
      // The toggle's parts may live in different files.
      "examples/b/package.json": '{ "dependencies": { "react": "^19" } }',
      "examples/b/index.html": goodIndex.replace(
        '<link rel="icon" href="/favicon.ico" />',
        '<link href="/favicon.ico" rel="icon" type="image/x-icon" />'
      ),
      "examples/b/src/styles.css": goodStyles,
      "examples/b/src/hooks.ts":
        'import { useEffect, useState } from "react";\nexport function useMode() {\n  const [mode] = useState("light");\n  useEffect(() => {\n    document.documentElement.setAttribute("data-mode", mode);\n    localStorage.setItem("theme", mode);\n  }, [mode]);\n}',
      "examples/b/src/client.tsx":
        'import { Button, PoweredByCloudflare } from "@cloudflare/kumo";\nimport { SunIcon } from "@phosphor-icons/react";\nexport const App = () => <><Button icon={<SunIcon />} /><PoweredByCloudflare /></>;',
      // Framework examples: only the favicon link. Guides and server-only examples: nothing.
      "examples/vue/package.json": '{ "dependencies": { "vue": "^3" } }',
      "examples/vue/index.html":
        '<html><head><link rel="icon" href="/favicon.ico"></head></html>',
      "examples/vue/src/styles.css": ":root { color: #111; }",
      "guides/g/package.json": "{}",
      "guides/g/index.html": "<html></html>",
      "guides/g/src/client.tsx": "export {};",
      "examples/s/package.json": "{}",
      "examples/s/src/index.ts": "export default {};"
    }
  }
} satisfies Check;
