/**
 * Seed the agent-think-skills R2 bucket from ./skills.
 *
 * Uploads every skills/<name>/SKILL.md to the bucket under the
 * `.agents/skills/<name>/SKILL.md` key consumed by Think's native
 * `skills.r2(...)` source. Run after editing a skill:
 *
 *   pnpm run seed:r2         # remote bucket
 *   pnpm run seed:r2 --local # local (cf dev) bucket
 */
import { readdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, "skills");
const local = process.argv.includes("--local");
const bucket = "agent-think-skills";

for (const name of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!name.isDirectory()) continue;
  const file = join(skillsDir, name.name, "SKILL.md");
  if (!existsSync(file)) continue;
  const key = `.agents/skills/${name.name}/SKILL.md`;
  const args = [
    "exec",
    "cf",
    "r2",
    "objects",
    "put",
    key,
    "--bucket-name",
    bucket,
    "--file",
    file,
    ...(local ? ["--local"] : [])
  ];
  console.log(`↑ ${key}${local ? " (local)" : ""}`);
  execFileSync("pnpm", args, { cwd: root, stdio: "inherit" });
}
console.log("done.");
