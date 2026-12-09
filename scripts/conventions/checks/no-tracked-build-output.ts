/**
 * Nothing under a `node_modules/` or `dist/` folder is committed: both are
 * written by `pnpm install` and the build, and ignored by git. A file there
 * is in git only if someone forced it in (`git add -f`), or if a folder's
 * ignore rule was lost, which shows here as an untracked file.
 */
import type { Check } from "../types.ts";

export default {
  name: "no-tracked-build-output",
  rule: "No file under a node_modules/ or dist/ folder is committed or left unignored: both are install and build output.",
  run: (ctx) =>
    ctx.files("**/node_modules/**", "**/dist/**").map((file) => ({
      file,
      message:
        "node_modules/ and dist/ are install and build output: do not commit or edit files here (git rm --cached it, and keep the folder ignored)."
    })),
  selfTest: {
    bad: {
      "packages/a/dist/index.js": "export {};",
      "examples/b/node_modules/c/index.js": "export {};"
    },
    good: {
      "packages/a/src/index.ts": "export {};",
      "packages/a/src/distribution.ts": "export {};",
      "packages/a/distro/index.ts": "export {};"
    }
  }
} satisfies Check;
