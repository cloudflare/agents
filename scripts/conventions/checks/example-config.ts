/**
 * The configuration files of examples and guides: package.json scripts
 * (examples only), the Vite plugins in vite.config.ts, and the `$schema` and
 * `assets` settings of wrangler.jsonc.
 *
 * Full-stack apps (a `vite.config.ts` or `index.html`) run through the
 * Cloudflare Vite plugin and start with `pnpm run start`; server-only apps run
 * Wrangler directly with `pnpm run dev`. Framework examples (full-stack, no
 * `react` dependency) need neither the React nor the Tailwind plugin, and
 * guides, which style themselves without Tailwind or Kumo, need no Tailwind
 * plugin.
 * The compatibility date and flags are `wrangler-config`'s rule. Apps that
 * differ on purpose are listed in `EXEMPTIONS`, with the reason.
 */
import {
  type ExampleApp,
  type Exemptions,
  exampleApps,
  importedModules,
  lineOf,
  sourceFiles,
  withoutExemptions
} from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

const EXEMPTIONS: Exemptions = {
  "examples/cross-domain": {
    rules: ["scripts.start", "vite:cloudflare", "assets.run_worker_first"],
    reason:
      "shows a client and an agent on different origins: Vite serves the client and wrangler dev the Worker, which serves no assets"
  },
  "examples/next/harnesses/codex": {
    rules: ["scripts.start", "scripts.deploy"],
    reason:
      "builds its Rust/Wasm kernel with cargo before Vite starts or builds"
  },
  "examples/plivo-voice-agent": {
    rules: ["scripts.dev", "scripts.deploy"],
    reason:
      "dev runs wrangler dev behind a cloudflared tunnel and deploy reads the deployed URL; both then point the Plivo application at the Worker"
  }
};

const TYPES = "wrangler types env.d.ts --include-runtime false";
const FULL_STACK_SCRIPTS: Record<string, string> = {
  start: "vite dev",
  deploy: "vite build && wrangler deploy",
  types: TYPES
};
const SERVER_ONLY_SCRIPTS: Record<string, string> = {
  dev: "wrangler dev",
  deploy: "wrangler deploy",
  types: TYPES
};

/** Uses all four Vite plugins (examples/mcp has no decorators, so no agents()). */
const VITE_MODEL = "examples/ai-chat/vite.config.ts";
const SCHEMA = "./node_modules/wrangler/config-schema.json";
/** Dependencies that route in the browser, so unknown paths must serve index.html. */
const CLIENT_ROUTERS = [
  "react-router",
  "react-router-dom",
  "@tanstack/react-router",
  "wouter",
  "vue-router"
];
/** A decorator at the start of a line: `@callable()`, `@callable`, `@something(…)`. */
const DECORATOR = /^\s*@[A-Za-z_$][\w$]*\s*(\(|$)/m;

function checkScripts(app: ExampleApp): Violation[] {
  const file = `${app.dir}/package.json`;
  const expected = app.fullStack ? FULL_STACK_SCRIPTS : SERVER_ONLY_SCRIPTS;
  const kind = app.fullStack ? "full-stack" : "server-only";
  const violations: Violation[] = [];
  for (const [name, value] of Object.entries(expected)) {
    if (app.scripts[name] === value) continue;
    violations.push({
      file,
      key: `scripts.${name}`,
      message: `Set scripts.${name} to "${value}" in this ${kind} example's package.json (found ${JSON.stringify(app.scripts[name] ?? null)}); every ${kind} example has the same ${Object.keys(
        expected
      )
        .join(", ")
        .replace(/, ([^,]*)$/, " and $1")} scripts.`
    });
  }
  if (app.fullStack && app.scripts.dev !== undefined) {
    violations.push({
      file,
      key: "scripts.dev",
      message: `Remove scripts.dev from this full-stack example's package.json: its development server is scripts.start ("vite dev"), run as pnpm run start.`
    });
  }
  return violations;
}

function checkVite(ctx: Context, app: ExampleApp): Violation[] {
  const file = `${app.dir}/vite.config.ts`;
  if (!ctx.exists(file)) return []; // example-files reports the missing file.
  const modules = importedModules(ctx.read(file));
  const plugins: [string, string, string][] = [
    ["cloudflare", "@cloudflare/vite-plugin", "cloudflare()"]
  ];
  if (app.react) plugins.push(["react", "@vitejs/plugin-react", "react()"]);
  if (app.react && !app.guide) {
    plugins.push(["tailwind", "@tailwindcss/vite", "tailwindcss()"]);
  }
  const usesDecorators = sourceFiles(ctx, app, "ts,tsx").some((source) =>
    DECORATOR.test(ctx.read(source))
  );
  if (usesDecorators) plugins.push(["agents", "agents/vite", "agents()"]);
  const violations: Violation[] = [];
  for (const [key, module, call] of plugins) {
    if (modules.has(module)) continue;
    const why =
      key === "agents"
        ? `this ${app.guide ? "guide" : "example"} uses decorators such as @callable(), and Vite's Oxc transform cannot compile them`
        : `every full-stack ${app.react ? "React " : ""}app is built with it`;
    violations.push({
      file,
      key: `vite:${key}`,
      message: `Add ${call} from "${module}" to the plugins in vite.config.ts: ${why} (see ${VITE_MODEL}).`
    });
  }
  return violations;
}

type Assets = {
  directory?: unknown;
  not_found_handling?: unknown;
  run_worker_first?: unknown;
};

function checkWrangler(ctx: Context, app: ExampleApp): Violation[] {
  const file = `${app.dir}/wrangler.jsonc`;
  if (!ctx.exists(file)) return []; // wrangler-config and example-files report other formats and absence.
  const text = ctx.read(file);
  let config: { $schema?: unknown; assets?: Assets };
  try {
    config = ctx.readJsonc(file) as typeof config;
  } catch {
    return []; // wrangler-config reports a file that does not parse.
  }
  const violations: Violation[] = [];
  if (config.$schema !== SCHEMA) {
    violations.push({
      file,
      line: lineOf(text, '"$schema"'),
      key: "$schema",
      message: `Set "$schema": "${SCHEMA}" in wrangler.jsonc (found ${JSON.stringify(config.$schema ?? null)}): relative to the app's own folder, it resolves in the workspace and when the app is copied out and installed on its own.`
    });
  }
  if (!app.fullStack) return violations;
  const assets = config.assets ?? {};
  if (assets.run_worker_first === undefined) {
    violations.push({
      file,
      line: lineOf(text, '"assets"'),
      key: "assets.run_worker_first",
      message: `Set assets.run_worker_first in wrangler.jsonc to the paths the Worker serves (for example ["/agents/*"]), so agent and API requests reach the Worker instead of the static assets.`
    });
  }
  if (assets.directory !== undefined) {
    violations.push({
      file,
      line: lineOf(text, '"directory"'),
      key: "assets.directory",
      message:
        "Remove assets.directory from wrangler.jsonc: the Cloudflare Vite plugin sets the assets folder from the Vite build."
    });
  }
  const router = CLIENT_ROUTERS.find((name) =>
    Object.hasOwn(app.dependencies, name)
  );
  if (router && assets.not_found_handling !== "single-page-application") {
    violations.push({
      file,
      line: lineOf(text, '"assets"'),
      key: "assets.not_found_handling",
      message: `Set assets.not_found_handling to "single-page-application" in wrangler.jsonc: this app routes in the browser (it depends on ${router}), so a reload on a client route must serve index.html.`
    });
  }
  return violations;
}

function run(ctx: Context): Violation[] {
  return withoutExemptions(
    exampleApps(ctx).flatMap((app) => [
      ...(app.guide ? [] : checkScripts(app)),
      ...(app.fullStack ? checkVite(ctx, app) : []),
      ...checkWrangler(ctx, app)
    ]),
    EXEMPTIONS
  );
}

const reactPackage = JSON.stringify({
  scripts: FULL_STACK_SCRIPTS,
  dependencies: { react: "^19" }
});
const reactVite = `import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare(), tailwindcss()]
});
`;
const fullStackWrangler = `{
  "$schema": "${SCHEMA}",
  // Agent routes go to the Worker.
  "assets": { "run_worker_first": ["/agents/*"] },
}`;

export default {
  name: "example-config",
  rule: 'Full-stack examples use the Cloudflare, React and Tailwind Vite plugins (plus agents() for decorators) and the scripts start "vite dev", deploy "vite build && wrangler deploy", types "wrangler types env.d.ts --include-runtime false"; server-only examples use dev "wrangler dev" and deploy "wrangler deploy"; wrangler.jsonc has "$schema": "./node_modules/wrangler/config-schema.json", run_worker_first, no assets.directory, and single-page-application not_found_handling for client routing.',
  run,
  selfTest: {
    bad: {
      // Full-stack with a dev script, no Tailwind, decorators without agents(), no $schema, assets.directory, a router without SPA fallback.
      "examples/a/package.json": JSON.stringify({
        scripts: { ...FULL_STACK_SCRIPTS, dev: "vite dev" },
        dependencies: { react: "^19", "react-router": "^7" }
      }),
      "examples/a/vite.config.ts":
        'import { cloudflare } from "@cloudflare/vite-plugin";\nimport react from "@vitejs/plugin-react";\nexport default { plugins: [react(), cloudflare()] };',
      "examples/a/src/server.ts":
        "export class A extends Agent {\n  @callable()\n  async hi() {}\n}",
      "examples/a/wrangler.jsonc":
        '{ "assets": { "directory": "public", "run_worker_first": ["/agents/*"] } }',
      // Server-only that starts with "start".
      "examples/b/package.json": JSON.stringify({
        scripts: { start: "wrangler dev", deploy: "wrangler deploy" }
      }),
      "examples/b/wrangler.jsonc": `{ "$schema": "../../node_modules/wrangler/config-schema.json" }`,
      // A guide without the Cloudflare plugin and run_worker_first.
      "guides/c/package.json": JSON.stringify({
        dependencies: { react: "^19" }
      }),
      "guides/c/vite.config.ts":
        'import react from "@vitejs/plugin-react";\nimport tailwindcss from "@tailwindcss/vite";\nexport default { plugins: [react(), tailwindcss()] };',
      "guides/c/wrangler.jsonc": `{ "$schema": "${SCHEMA}" }`
    },
    good: {
      "examples/a/package.json": JSON.stringify({
        scripts: FULL_STACK_SCRIPTS,
        dependencies: { react: "^19", "react-router": "^7" }
      }),
      "examples/a/vite.config.ts": reactVite,
      "examples/a/src/server.ts":
        "export class A extends Agent {\n  @callable()\n  async hi() {}\n}",
      "examples/a/wrangler.jsonc": `{
  "$schema": "${SCHEMA}",
  "assets": {
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/agents/*"]
  }
}`,
      // No decorators: agents() is optional. JSDoc tags are not decorators.
      "examples/d/package.json": reactPackage,
      "examples/d/vite.config.ts":
        'import { cloudflare } from "@cloudflare/vite-plugin";\nimport tailwindcss from "@tailwindcss/vite";\nimport react from "@vitejs/plugin-react";\nexport default { plugins: [react(), cloudflare(), tailwindcss()] };',
      "examples/d/src/server.ts": "/**\n * @param x a value\n */\nexport {};",
      "examples/d/wrangler.jsonc": fullStackWrangler,
      // A framework example needs only the Cloudflare plugin.
      "examples/vue/package.json": JSON.stringify({
        scripts: FULL_STACK_SCRIPTS,
        dependencies: { vue: "^3" }
      }),
      "examples/vue/vite.config.ts":
        'import { cloudflare } from "@cloudflare/vite-plugin";\nimport vue from "@vitejs/plugin-vue";\nexport default { plugins: [vue(), cloudflare()] };',
      "examples/vue/wrangler.jsonc": fullStackWrangler,
      "examples/b/package.json": JSON.stringify({
        scripts: SERVER_ONLY_SCRIPTS
      }),
      "examples/b/wrangler.jsonc": `{ "$schema": "${SCHEMA}" }`,
      // Exempt by name: dev and deploy scripts of its own.
      "examples/plivo-voice-agent/package.json": JSON.stringify({
        scripts: {
          dev: "tsx scripts/dev.ts",
          deploy: "tsx scripts/deploy.ts",
          types: TYPES
        }
      }),
      "examples/plivo-voice-agent/wrangler.jsonc": `{ "$schema": "${SCHEMA}" }`,
      // Guides keep scripts of their own, and need no Tailwind plugin.
      "guides/c/package.json": JSON.stringify({
        scripts: { start: "vite dev" },
        dependencies: { react: "^19" }
      }),
      "guides/c/vite.config.ts":
        'import { cloudflare } from "@cloudflare/vite-plugin";\nimport react from "@vitejs/plugin-react";\nexport default { plugins: [react(), cloudflare()] };',
      "guides/c/wrangler.jsonc": fullStackWrangler
    }
  }
} satisfies Check;
