/**
 * The example and guide apps the `example-*` checks and `kumo-usage` look
 * at, and the facts about each that decide which rules apply to it.
 *
 * An app is a folder with a package.json at `examples/<name>`,
 * `examples/next/<name>`, `examples/next/harnesses/<name>`,
 * `examples/next/tools/<name>` or `guides/<name>` (the workspace globs in
 * pnpm-workspace.yaml). A new nesting level needs a glob here.
 */
import type { Context, Violation } from "./types.ts";

export const APP_PACKAGE_GLOBS = [
  "examples/*/package.json",
  "examples/next/*/package.json",
  "examples/next/harnesses/*/package.json",
  "examples/next/tools/*/package.json",
  "guides/*/package.json"
];

/** The example messages point at as a model: its configuration, index.html, styles.css and ModeToggle pass every check. */
export const MODEL_EXAMPLE = "examples/mcp";

export interface ExampleApp {
  /** Repository-relative folder, for example `examples/ai-chat`. */
  dir: string;
  /** Under `guides/`: guides follow only the file, Vite, Wrangler, tsconfig and secrets rules of examples. */
  guide: boolean;
  /** Has a `vite.config.ts` or an `index.html`: a frontend and a Worker. Otherwise server-only. */
  fullStack: boolean;
  /**
   * Lists `react` in its dependencies or has `.tsx`/`.jsx` files under `src/`
   * (the guides take React from the root package.json). A full-stack app
   * that is not React is a framework example (for example
   * `examples/vue-chat`): it may drop React, Tailwind and Kumo and everything
   * built on them.
   */
  react: boolean;
  /** `dependencies` and `devDependencies` together. */
  dependencies: Record<string, string>;
  scripts: Record<string, string>;
}

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

export function exampleApps(ctx: Context): ExampleApp[] {
  return ctx.files(...APP_PACKAGE_GLOBS).map((file) => {
    const dir = file.slice(0, -"/package.json".length);
    let pkg: PackageJson = {};
    try {
      pkg = ctx.readJsonc(file) as PackageJson;
    } catch {
      // An unreadable package.json fails `sherif` and the build; here it is an app with no scripts or dependencies.
    }
    const dependencies = { ...pkg.devDependencies, ...pkg.dependencies };
    return {
      dir,
      guide: dir.startsWith("guides/"),
      fullStack:
        ctx.exists(`${dir}/vite.config.ts`) || ctx.exists(`${dir}/index.html`),
      react:
        Object.hasOwn(dependencies, "react") ||
        ctx.files(`${dir}/src/**/*.{tsx,jsx}`).length > 0,
      dependencies,
      scripts: pkg.scripts ?? {}
    };
  });
}

/**
 * Rules that apps break on purpose, by app folder: the violation keys the
 * app is exempt from (a violation without a key is named by its path in the
 * app, such as `src/index.ts`), and the reason, in one line.
 */
export type Exemptions = Record<string, { rules: string[]; reason: string }>;

/** The violations that no exemption covers. */
export function withoutExemptions(
  violations: Violation[],
  exemptions: Exemptions
): Violation[] {
  return violations.filter(
    (violation) =>
      !Object.entries(exemptions).some(
        ([dir, { rules }]) =>
          violation.file.startsWith(`${dir}/`) &&
          rules.includes(violation.key ?? violation.file.slice(dir.length + 1))
      )
  );
}

/** The app's source files with the given extensions, under `src/`. */
export function sourceFiles(
  ctx: Context,
  app: ExampleApp,
  extensions = "ts,tsx,js,jsx,vue,svelte,css,html"
): string[] {
  return ctx.files(`${app.dir}/src/**/*.{${extensions}}`);
}

/** The 1-indexed line of the first match of `pattern` in `text`, for the report only. */
export function lineOf(
  text: string,
  pattern: RegExp | string
): number | undefined {
  const index =
    typeof pattern === "string" ? text.indexOf(pattern) : text.search(pattern);
  if (index === -1) return undefined;
  return text.slice(0, index).split("\n").length;
}

/** Module specifiers a file imports (static `import … from "x"` and `import "x"`). */
export function importedModules(text: string): Set<string> {
  const modules = new Set<string>();
  for (const match of text.matchAll(
    /\bimport\s+(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/g
  )) {
    modules.add(match[1]);
  }
  return modules;
}
