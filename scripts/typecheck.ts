import { exec, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import fg from "fast-glob";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const maxRetries = 3;

const filter = process.argv[2];

// `cf workers types` writes each project's `Env` types to
// `.cloudflare/types/index.d.ts`, which is not committed, so generate them
// before type-checking. The runtime types come from @cloudflare/workers-types.
const cfConfigs: string[] = [];
for await (const file of await fg.glob("**/cloudflare.config.ts", {
  followSymbolicLinks: false,
  ignore: ["**/node_modules/**"]
})) {
  if (filter && !file.includes(filter)) continue;
  cfConfigs.push(file);
}
// Run cf's script with Node, not `node_modules/.bin/cf`: on Windows that is a
// .cmd file, which `execFile` can't launch without a shell.
const cfPackageJson = createRequire(import.meta.url).resolve("cf/package.json");
const { bin } = JSON.parse(await readFile(cfPackageJson, "utf8")) as {
  bin: { cf: string };
};
const cfBin = path.resolve(path.dirname(cfPackageJson), bin.cf);
console.log(`Generating types for ${cfConfigs.length} cf projects...`);
const typesQueue = [...cfConfigs];
await Promise.all(
  Array.from({ length: Math.max(os.cpus().length, 2) }, async () => {
    for (let file = typesQueue.shift(); file; file = typesQueue.shift()) {
      try {
        await execFileAsync(
          process.execPath,
          [cfBin, "workers", "types", "--no-include-runtime"],
          {
            cwd: path.dirname(file),
            env: { ...process.env, CF_SEND_TELEMETRY: "false" }
          }
        );
      } catch (rawError: unknown) {
        const error = rawError as { stdout?: string; stderr?: string };
        console.error(`  ❌ cf workers types in ${path.dirname(file)}`);
        console.error(error.stderr || error.stdout || "");
        process.exit(1);
      }
    }
  })
);

const tsconfigs: string[] = [];

for await (const file of await fg.glob("**/tsconfig.json", {
  followSymbolicLinks: false,
  ignore: ["**/node_modules/**"]
})) {
  if (filter && !file.includes(filter)) continue;
  tsconfigs.push(file);
}

const concurrency = Math.max(os.cpus().length, 2);
console.log(
  `Typechecking ${tsconfigs.length} projects (${concurrency} concurrent)...`
);

type Result = {
  tsconfig: string;
  success: boolean;
  attempts: number;
  output: string;
};

async function checkProject(tsconfig: string): Promise<Result> {
  let output = "";

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      await execAsync(`tsrs -p ${tsconfig}`);
      return { tsconfig, success: true, attempts: attempt, output: "" };
    } catch (rawError: unknown) {
      const error = rawError as { stdout?: string; stderr?: string };
      output = error.stdout || error.stderr || "";

      if (attempt <= maxRetries) {
        console.warn(
          `  ⚠️  ${tsconfig} failed attempt ${attempt}; retrying (${attempt}/${maxRetries})...`
        );
      }
    }
  }

  return { tsconfig, success: false, attempts: maxRetries + 1, output };
}

// Run with concurrency limit
const results: Result[] = [];
const queue = [...tsconfigs];
const active: Promise<void>[] = [];

async function runNext(): Promise<void> {
  while (queue.length > 0) {
    const tsconfig = queue.shift()!;
    const result = await checkProject(tsconfig);
    results.push(result);
    if (result.success) {
      const retrySuffix =
        result.attempts > 1 ? ` after ${result.attempts} attempts` : "";
      console.log(`  ✅ ${result.tsconfig}${retrySuffix}`);
    } else {
      console.error(
        `  ❌ ${result.tsconfig} after ${result.attempts} attempts`
      );
    }
  }
}

for (let i = 0; i < concurrency; i++) {
  active.push(runNext());
}

await Promise.all(active);

const failed = results.filter((r) => !r.success);

if (failed.length > 0) {
  console.error(
    `\n${failed.length} of ${tsconfigs.length} projects failed to typecheck:\n`
  );
  for (const f of failed) {
    console.error(`--- ${f.tsconfig} ---`);
    console.error(f.output);
    console.error("");
  }
  process.exit(1);
}

console.log(`\nAll ${tsconfigs.length} projects typecheck successfully!`);
