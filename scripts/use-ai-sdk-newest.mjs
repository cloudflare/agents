// Moves the workspace to the newest AI SDK 7.x releases its packages' ranges
// allow: what a user who installs today gets. The lockfile pins the versions
// the repo was last updated to, which can be months behind.
//
// Meant for throwaway CI checkouts: it rewrites manifests and the lockfile and
// is never a committed change.
//
// Usage: node scripts/use-ai-sdk-newest.mjs

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const run = (command) => execSync(command, { stdio: "inherit" });

const installed = (pkg, name) => {
  const require = createRequire(path.resolve(pkg, "package.json"));
  return JSON.parse(readFileSync(require.resolve(`${name}/package.json`)))
    .version;
};

run('pnpm up -r ai "@ai-sdk/*"');

// `@ai-sdk/react` is an optional peer of some packages, so the update above
// leaves their copy where the lockfile had it, and with it a second `ai`. One
// override moves every copy to the version just resolved.
const react = installed("packages/think", "@ai-sdk/react");
const workspace = "pnpm-workspace.yaml";
const yaml = readFileSync(workspace, "utf8");
if (!yaml.includes("\noverrides:\n")) {
  throw new Error(`${workspace} has no overrides block to add to`);
}
writeFileSync(
  workspace,
  yaml.replace(
    "\noverrides:\n",
    `\noverrides:\n  "@ai-sdk/react": "${react}"\n`
  )
);
run("pnpm install --no-frozen-lockfile");

// Every package under test must resolve the same single copy of each.
const packages = ["packages/think", "packages/ai-chat", "packages/agents"];
const versions = {};
for (const name of ["ai", "@ai-sdk/react"]) {
  const found = new Set(packages.map((pkg) => installed(pkg, name)));
  if (found.size !== 1) {
    throw new Error(`${name} resolves to several versions: ${[...found]}`);
  }
  versions[name] = [...found][0];
}
console.log(`AI SDK under test: ${JSON.stringify(versions)}`);
