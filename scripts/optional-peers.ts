/**
 * A Worker that only extends Think must bundle without any optional peer
 * installed (issue #2842: `just-bash`, needed only to run Bash skill
 * scripts, was imported statically and broke every such bundle).
 *
 * This bundles the smallest Think Worker from the built packages, with every
 * optional peer of the packages it pulls in treated as absent: an optional
 * peer reached by a static import fails the check and names the chain to it.
 * One loaded with `import()` is reported as loaded on demand (it must sit in
 * a `try`, or wrangler still refuses to bundle it). Only our own packages'
 * files are walked; other packages are left out of the bundle.
 *
 * Needs the packages built (`pnpm run build`).
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve } from "node:path";

type Manifest = {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  exports?: Record<string, { import?: string } | string>;
};

const manifest = (dir: string): Manifest =>
  JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as Manifest;

// What installing @cloudflare/think brings: itself, its dependencies and its
// required peers. An optional peer of any of them is absent unless one of
// them also needs it.
const think = manifest("packages/think");
const pulledIn = [
  "packages/think",
  "packages/agents",
  "packages/ai-chat",
  "packages/codemode"
].map(manifest);

const optionalOf = (pkg: Manifest) =>
  Object.entries(pkg.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta.optional === true)
    .map(([name]) => name);

const present = new Set([
  ...Object.keys(think.dependencies ?? {}),
  ...Object.keys(think.peerDependencies ?? {}).filter(
    (name) => !optionalOf(think).includes(name)
  )
]);
const absent = [...new Set(pulledIn.flatMap(optionalOf))]
  .filter((name) => !present.has(name))
  .sort();

const thinkEntry = think.exports?.["."];
const thinkMain = resolve(
  "packages/think",
  typeof thinkEntry === "string" ? thinkEntry : (thinkEntry?.import ?? "")
);
if (!existsSync(thinkMain)) {
  console.error(
    `Optional peers: ${relative(".", thinkMain)} is not built. Run \`pnpm run build\` first.`
  );
  process.exit(1);
}

const packageOf = (specifier: string) =>
  specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];

const { build } = createRequire(resolve("packages/agents/package.json"))(
  "esbuild"
) as typeof import("esbuild");

const ours = new Set(pulledIn.map((pkg) => pkg.name));
const reached: string[] = [];
const lazy = new Set<string>();

const result = await build({
  stdin: {
    contents: `import { Think } from "@cloudflare/think";\nexport class MyAgent extends Think {}\nexport default { fetch: () => new Response("ok") };\n`,
    resolveDir: resolve("packages/think"),
    loader: "ts"
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "import"],
  logLevel: "silent",
  plugins: [
    {
      name: "optional-peers-absent",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^@cloudflare\/think$/ }, () => ({
          path: thinkMain
        }));
        pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
          const name = packageOf(args.path);
          // Only our own packages are walked: what a third-party package
          // imports is its own business.
          if (ours.has(name)) return undefined;
          if (absent.includes(name)) {
            if (args.kind === "dynamic-import") lazy.add(name);
            else
              reached.push(
                `${name}: static import of "${args.path}" in ${relative(".", args.importer)}`
              );
          }
          return { path: args.path, external: true };
        });
      }
    }
  ]
}).catch((error: unknown) => {
  console.error("Optional peers: the minimal Think Worker did not bundle.");
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

if (reached.length > 0) {
  console.error(
    "Optional peers: a Worker that only extends Think reaches an optional peer by a static import, so it cannot bundle without that package installed:"
  );
  for (const line of reached) console.error(`  ${line}`);
  console.error(
    `Load it with \`await import()\` inside a \`try\` where it is used. (Checked as absent: ${absent.join(", ")}.)`
  );
  process.exit(1);
}

const bytes = result.outputFiles.reduce(
  (sum, file) => sum + file.contents.length,
  0
);
console.log(
  `Optional peers: a Worker that only extends Think bundles (${bytes} bytes) with ${absent.length} optional peers absent` +
    (lazy.size > 0
      ? `; loaded only on demand: ${[...lazy].sort().join(", ")}.`
      : ".")
);
