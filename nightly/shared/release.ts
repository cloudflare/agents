import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The exact cf and Wrangler versions installed for the fixture in `dir`. A
 * build of the release is installed without this repository's lockfile, so a
 * version range could give it another runtime than this repository's build.
 */
export function installedTools(dir: string): Record<string, string> {
  return Object.fromEntries(
    ["cf", "wrangler"].map((name) => {
      const manifest = path.join(dir, "node_modules", name, "package.json");
      return [name, JSON.parse(readFileSync(manifest, "utf8")).version];
    })
  );
}
