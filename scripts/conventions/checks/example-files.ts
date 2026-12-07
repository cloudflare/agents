/**
 * The files every example and guide has, by kind; their tsconfig extends the
 * repository's shared config; and the only secrets file they commit is a
 * `.env.example` sample.
 *
 * A full-stack app has a `vite.config.ts` or an `index.html`; any other is
 * server-only. Whether the Wrangler configuration is `.jsonc` is
 * `wrangler-config`'s rule; this check only asks that one exists. Apps that
 * differ on purpose are listed in `EXEMPTIONS`, with the reason.
 */
import {
  type ExampleApp,
  type Exemptions,
  exampleApps,
  MODEL_EXAMPLE,
  withoutExemptions
} from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

const EXEMPTIONS: Exemptions = {
  "examples/mcp-server": {
    rules: ["extends"],
    reason:
      "a minimal MCP server on the MCP SDK alone: it does not depend on agents, whose agents/tsconfig it would extend"
  }
};

/** One required file: its path in the app (or alternatives, the first preferred), and what it is. */
type Required = { paths: string[]; what: string };

const FULL_STACK: Required[] = [
  { paths: ["package.json"], what: "name, dependencies and scripts" },
  {
    paths: ["vite.config.ts"],
    what: "the Vite configuration with the Cloudflare plugin"
  },
  { paths: ["tsconfig.json"], what: 'extending "agents/tsconfig"' },
  { paths: ["index.html"], what: "the Vite entry point" },
  {
    paths: ["README.md"],
    what: "what the example demonstrates and how to run it"
  },
  {
    paths: ["public/favicon.ico"],
    what: `the Cloudflare favicon; copy ${MODEL_EXAMPLE}/public/favicon.ico`
  },
  {
    paths: ["src/server.ts"],
    what: "the Worker entry point, named by main in wrangler.jsonc"
  },
  { paths: ["src/client.tsx"], what: "the React client entry" },
  { paths: ["src/styles.css"], what: "the Kumo and Tailwind imports" }
];

const SERVER_ONLY: Required[] = [
  { paths: ["package.json"], what: "name, dependencies and scripts" },
  { paths: ["tsconfig.json"], what: 'extending "agents/tsconfig"' },
  {
    paths: ["README.md"],
    what: "what the example demonstrates and how to run it"
  },
  {
    paths: ["src/index.ts"],
    what: "the Worker entry point, named by main in wrangler.jsonc"
  }
];

const GUIDE: Required[] = [
  { paths: ["package.json"], what: "name, dependencies and scripts" },
  {
    paths: ["vite.config.ts"],
    what: "the Vite configuration with the Cloudflare plugin"
  },
  { paths: ["tsconfig.json"], what: 'extending "agents/tsconfig"' },
  { paths: ["index.html"], what: "the Vite entry point" },
  {
    paths: ["src/server.ts"],
    what: "the Worker entry point, named by main in wrangler.jsonc"
  },
  { paths: ["src/client.tsx"], what: "the React client entry" },
  { paths: ["README.md"], what: "the tutorial itself" }
];

function requiredFiles(app: ExampleApp): Required[] {
  if (app.guide) return GUIDE;
  if (!app.fullStack) return SERVER_ONLY;
  if (app.react) return FULL_STACK;
  // A framework example (no React) keeps the structure; its client entry need not be TSX.
  return FULL_STACK.map((required) =>
    required.paths[0] === "src/client.tsx"
      ? {
          paths: ["src/client.ts", "src/client.tsx"],
          what: "the client entry"
        }
      : required
  );
}

function kindOf(app: ExampleApp): string {
  if (app.guide) return "guide";
  if (!app.fullStack)
    return "server-only example (it has no vite.config.ts or index.html)";
  return "full-stack example (it has a vite.config.ts or index.html)";
}

function checkApp(ctx: Context, app: ExampleApp): Violation[] {
  const violations: Violation[] = [];
  for (const { paths, what } of requiredFiles(app)) {
    if (paths.some((path) => ctx.exists(`${app.dir}/${path}`))) continue;
    violations.push({
      file: `${app.dir}/${paths[0]}`,
      message: `${app.dir} is a ${kindOf(app)} and has no ${paths.join(" or ")} (${what}). Add it: every ${app.guide ? "guide" : "example of this kind"} has the same layout.`
    });
  }
  if (
    !["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some((name) =>
      ctx.exists(`${app.dir}/${name}`)
    )
  ) {
    violations.push({
      file: `${app.dir}/wrangler.jsonc`,
      message: `${app.dir} has no wrangler.jsonc; add the Worker's configuration there, as every example and guide has.`
    });
  }
  const tsconfig = `${app.dir}/tsconfig.json`;
  if (ctx.exists(tsconfig)) {
    let extendsValue: unknown;
    try {
      extendsValue = (ctx.readJsonc(tsconfig) as { extends?: unknown }).extends;
    } catch (error) {
      violations.push({ file: tsconfig, key: "parse", message: String(error) });
      return violations;
    }
    const extended = Array.isArray(extendsValue)
      ? extendsValue
      : [extendsValue];
    if (!extended.includes("agents/tsconfig")) {
      violations.push({
        file: tsconfig,
        key: "extends",
        message: `Set "extends": "agents/tsconfig" in this tsconfig.json so the ${app.guide ? "guide" : "example"} uses the repository's shared strict TypeScript settings (found ${JSON.stringify(extendsValue ?? null)}).`
      });
    }
  }
  return violations;
}

/** `.env`, `.env.<anything>` and `.dev.vars*`, by file name. */
const SECRETS_FILE = /(^|\/)\.(env|dev\.vars)(\.[^/]*)?$/;

function checkSecretsFiles(ctx: Context): Violation[] {
  return ctx
    .files("examples/**", "guides/**")
    .filter(
      (file) => SECRETS_FILE.test(file) && !file.endsWith("/.env.example")
    )
    .map((file) => ({
      file,
      message: /\.example$|\.sample$|\.template$/.test(file)
        ? "Name the sample of an app's secrets .env.example (one KEY=placeholder line per secret), the one name every example and guide uses."
        : "Do not commit .env or .dev.vars files: they hold real secrets. Commit a .env.example with placeholder values instead, and keep the real file ignored."
    }));
}

function run(ctx: Context): Violation[] {
  return withoutExemptions(
    [
      ...exampleApps(ctx).flatMap((app) => checkApp(ctx, app)),
      ...checkSecretsFiles(ctx)
    ],
    EXEMPTIONS
  );
}

const tsconfig = '{ "extends": "agents/tsconfig" }';

export default {
  name: "example-files",
  rule: "Full-stack examples have package.json, vite.config.ts, wrangler.jsonc, tsconfig.json (extending agents/tsconfig), index.html, README.md, public/favicon.ico, src/server.ts, src/client.tsx and src/styles.css; server-only examples have package.json, wrangler.jsonc, tsconfig.json, README.md and src/index.ts; guides have the full-stack set without favicon and styles; secrets go in .env / .env.example.",
  run,
  selfTest: {
    bad: {
      // Full-stack without a favicon, with src/index.ts for src/server.ts, and a tsconfig of its own.
      "examples/a/package.json": '{ "dependencies": { "react": "^19" } }',
      "examples/a/vite.config.ts": "export default {};",
      "examples/a/wrangler.jsonc": "{}",
      "examples/a/tsconfig.json": '{ "compilerOptions": {} }',
      "examples/a/index.html": "<html></html>",
      "examples/a/README.md": "# A",
      "examples/a/src/index.ts": "export default {};",
      "examples/a/src/client.tsx": "",
      "examples/a/src/styles.css": "",
      // Server-only with src/server.ts and no Wrangler configuration.
      "examples/next/b/package.json": "{}",
      "examples/next/b/tsconfig.json": tsconfig,
      "examples/next/b/README.md": "# B",
      "examples/next/b/src/server.ts": "export default {};",
      // A guide without src/client.tsx.
      "guides/c/package.json": "{}",
      "guides/c/vite.config.ts": "export default {};",
      "guides/c/wrangler.jsonc": "{}",
      "guides/c/tsconfig.json": tsconfig,
      "guides/c/index.html": "<html></html>",
      "guides/c/src/server.ts": "export default {};",
      "guides/c/README.md": "# C",
      // Secrets files.
      "examples/d/.dev.vars.example": "KEY=x",
      "examples/d/.env": "KEY=real",
      "guides/c/.dev.vars": "KEY=real"
    },
    good: {
      "examples/a/package.json": '{ "dependencies": { "react": "^19" } }',
      "examples/a/vite.config.ts": "export default {};",
      "examples/a/wrangler.jsonc": "{}",
      "examples/a/tsconfig.json":
        '{\n  // shared\n  "extends": "agents/tsconfig",\n}',
      "examples/a/index.html": "<html></html>",
      "examples/a/README.md": "# A",
      "examples/a/public/favicon.ico": "",
      "examples/a/src/server.ts": "export default {};",
      "examples/a/src/client.tsx": "",
      "examples/a/src/styles.css": "",
      "examples/a/.env.example": "KEY=placeholder",
      // A framework example may have src/client.ts.
      "examples/vue/package.json": '{ "dependencies": { "vue": "^3" } }',
      "examples/vue/vite.config.ts": "export default {};",
      "examples/vue/wrangler.jsonc": "{}",
      "examples/vue/tsconfig.json": tsconfig,
      "examples/vue/index.html": "<html></html>",
      "examples/vue/README.md": "# Vue",
      "examples/vue/public/favicon.ico": "",
      "examples/vue/src/server.ts": "export default {};",
      "examples/vue/src/client.ts": "",
      "examples/vue/src/styles.css": "",
      "examples/next/b/package.json": "{}",
      "examples/next/b/wrangler.jsonc": "{}",
      "examples/next/b/tsconfig.json": tsconfig,
      "examples/next/b/README.md": "# B",
      "examples/next/b/src/index.ts": "export default {};",
      // A guide's wrangler.toml is wrangler-config's problem, not this check's.
      "guides/c/package.json": "{}",
      "guides/c/vite.config.ts": "export default {};",
      "guides/c/wrangler.toml": "",
      "guides/c/tsconfig.json": tsconfig,
      "guides/c/index.html": "<html></html>",
      "guides/c/src/server.ts": "export default {};",
      "guides/c/src/client.tsx": "",
      "guides/c/README.md": "# C",
      "guides/c/.env.example": "KEY=placeholder",
      // Exempt by name: a tsconfig of its own.
      "examples/mcp-server/package.json": "{}",
      "examples/mcp-server/wrangler.jsonc": "{}",
      "examples/mcp-server/tsconfig.json": '{ "compilerOptions": {} }',
      "examples/mcp-server/README.md": "# MCP server",
      "examples/mcp-server/src/index.ts": "export default {};",
      // Outside examples/ and guides/, and a nested package that is not an app.
      "agent-think/.env_example": "KEY=x",
      "examples/a/src/fixtures/package.json": "{}"
    }
  }
} satisfies Check;
