/**
 * Links in a package's docs folder (`docs/<package>/`, which the package's
 * build copies into its npm tarball): a link to another page of the same
 * folder is relative, and no relative link leaves the folder. A relative
 * link that leaves it breaks in the npm package, which ships only that
 * folder; a GitHub URL to a page of the same folder sends a reader of the
 * installed package to GitHub, and to `main` rather than their version.
 *
 * Baseline key: `link:<target as written>`.
 */
import { posix } from "node:path";
import { readMarkdown } from "../markdown-lines.ts";
import type { Check, Context, Violation } from "../types.ts";

const REPOSITORY_URL =
  /^https?:\/\/(?:github\.com\/cloudflare\/agents\/(?:blob|tree)|raw\.githubusercontent\.com\/cloudflare\/agents)\/[^/]+\/([^?#]*)/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files("docs/*/**/*.md")) {
    const folder = file.split("/").slice(0, 2).join("/");
    for (const { line, target } of readMarkdown(ctx.read(file)).links) {
      const key = `link:${target}`;
      const repository = REPOSITORY_URL.exec(target);
      if (repository) {
        const path = posix.normalize(repository[1]).replace(/\/$/, "");
        if (path === folder || path.startsWith(`${folder}/`)) {
          const relative =
            posix.relative(posix.dirname(file), path) || posix.basename(path);
          const anchor = target.includes("#")
            ? target.slice(target.indexOf("#"))
            : "";
          violations.push({
            file,
            line,
            key,
            message: `Link to ${path} with the relative path ${relative.startsWith(".") ? relative : `./${relative}`}${anchor}: pages in ${folder}/ link each other relatively, so the link works in the installed npm package.`
          });
        }
        continue;
      }
      if (SCHEME.test(target) || target.startsWith("#")) continue;
      const path = target.replace(/[?#].*$/, "");
      if (target.startsWith("/")) {
        violations.push({
          file,
          line,
          key,
          message: `Replace the root-relative link ${target} with a full URL (https://developers.cloudflare.com/… or https://github.com/cloudflare/agents/blob/main/…): it resolves neither on GitHub nor in the npm package, which ships ${folder}/ alone.`
        });
        continue;
      }
      const resolved = posix.normalize(posix.join(posix.dirname(file), path));
      if (resolved === folder || resolved.startsWith(`${folder}/`)) continue;
      violations.push({
        file,
        line,
        key,
        message: `Link to ${resolved} with an absolute URL (https://github.com/cloudflare/agents/blob/main/${resolved}${target.slice(path.length)}), not the relative ${target}: the npm package ships only ${folder}/, so a relative link out of it breaks there.`
      });
    }
  }
  return violations;
}

export default {
  name: "docs-links",
  rule: "Link within a package directory using relative paths (./state.md); link across package directories with an absolute repository URL.",
  run,
  selfTest: {
    bad: {
      "docs/agents/a.md":
        "See [state](https://github.com/cloudflare/agents/blob/main/docs/agents/state.md#sync).\n",
      "docs/agents/harnesses/b.md": "See [Think](../../think/index.md).\n",
      "docs/think/c.md": "[Example](../../examples/x/)\n",
      "docs/voice/d.md": "See [securing](/securing-agents).\n",
      "docs/codemode/e.md":
        '[ref]: ../agents/index.md\n\n<a href="../agents/x.md">x</a>\n'
    },
    good: {
      "docs/agents/a.md":
        "See [state](./state.md#sync), [pi](harnesses/pi.md) and [Think](https://github.com/cloudflare/agents/blob/main/docs/think/index.md).\n\n[top](#a) [site](https://developers.cloudflare.com/agents/) [mail](mailto:a@b.c)\n\n```md\n[x](../../outside.md)\n```\n\nCode: `[x](../y.md)`\n",
      "docs/agents/harnesses/b.md":
        "See [tasks](../tasks.md) and [index](../).\n",
      "docs/index.md": "- [agents](./agents/index.md)\n",
      "docs/AGENTS.md": "[design](../design/AGENTS.md)\n"
    }
  }
} satisfies Check;
