/**
 * A Worker that only extends Think must bundle without any optional peer
 * installed (issue #2842: `just-bash`, needed only to run Bash skill
 * scripts, was imported statically and broke every such bundle).
 *
 * This bundles the smallest Think Worker from the built packages, with every
 * optional peer of the packages it pulls in treated as absent: an optional
 * peer reached by a static import fails the check and names the chain to it.
 * One loaded with `import()` is made unresolvable, as a package that is not
 * installed is: the bundler lets that through only inside a `try`, so an
 * `import()` outside one fails the check too. Only our own packages' files
 * are walked; other packages are left out of the bundle.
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

// An absent peer loaded with `import()` must be as unresolvable to the
// bundler as a package that is not installed, so the bundler itself decides:
// it lets an unresolved `import()` through only inside a `try`. The packages
// are installed in this repo, so each such specifier is rewritten to one that
// cannot resolve.
const MISSING = "optional-peer-not-installed/";
const DYNAMIC_IMPORT = /\bimport\(\s*(["'])([^"']+)\1\s*\)/g;

type Failure = {
  text: string;
  location?: { file: string; line: number } | null;
};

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
          // Left to the bundler, which cannot resolve it.
          if (args.path.startsWith(MISSING)) return undefined;
          const name = packageOf(args.path);
          // Only our own packages are walked: what a third-party package
          // imports is its own business.
          if (ours.has(name)) return undefined;
          if (absent.includes(name))
            reached.push(
              `${name}: static import of "${args.path}" in ${relative(".", args.importer)}`
            );
          return { path: args.path, external: true };
        });
        pluginBuild.onLoad({ filter: /\.m?js$/ }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const contents = source.replace(
            DYNAMIC_IMPORT,
            (whole, quote: string, specifier: string) => {
              const name = packageOf(specifier);
              if (!absent.includes(name)) return whole;
              lazy.add(name);
              return `import(${quote}${MISSING}${specifier}${quote})`;
            }
          );
          return contents === source ? undefined : { contents, loader: "js" };
        });
      }
    }
  ]
}).catch((error: unknown) => {
  const failures =
    (error as { errors?: Failure[] } | null)?.errors ?? ([] as Failure[]);
  const unguarded = failures.filter((failure) =>
    failure.text.includes(MISSING)
  );
  if (unguarded.length > 0) {
    console.error(
      "Optional peers: a Worker that only extends Think loads an optional peer with an `import()` that is not inside a `try`, so it cannot bundle without that package installed:"
    );
    for (const failure of unguarded) {
      const specifier = failure.text.split(MISSING)[1]?.replace(/"$/, "");
      const where = failure.location
        ? ` in ${relative(".", failure.location.file)}:${failure.location.line}`
        : "";
      console.error(`  ${specifier}: import("${specifier}")${where}`);
    }
    console.error(
      "Put the `import()` inside a `try` and say which package to install in the `catch`."
    );
  } else {
    console.error("Optional peers: the minimal Think Worker did not bundle.");
    console.error(error instanceof Error ? error.message : String(error));
  }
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
