/**
 * The user-facing docs (`docs/**\/*.md`, which are published to
 * developers.cloudflare.com/agents/ and in the npm packages) follow the
 * Cloudflare style guide: no contractions in prose, and code examples in
 * TypeScript.
 *
 * Contractions are looked for in prose only: code fences, inline code, HTML
 * comments and YAML front matter are skipped. The apostrophe may be `'`,
 * `’` or `ʼ` (U+02BC). A fence may be labelled with a language that is
 * not program code (a shell command, configuration, output); any other
 * label, such as `js` or `python`, fails, except in the docs listed in
 * `JAVASCRIPT_ON_PURPOSE`, whose code must be JavaScript.
 *
 * Baseline keys: `contraction:<word>` (one entry covers every use of that
 * word in the file) and `fence:<language>`.
 */
import { readMarkdown } from "../markdown-lines.ts";
import type { Check, Context, Violation } from "../types.ts";

const TYPESCRIPT = ["ts", "tsx", "typescript"];

/** Fence labels for what is not program code, so not a code example in another language. */
const NOT_PROGRAM_CODE = [
  "",
  "bash",
  "sh",
  "shell",
  "console",
  "json",
  "jsonc",
  "toml",
  "yaml",
  "yml",
  "ini",
  "dotenv",
  "env",
  "text",
  "txt",
  "plaintext",
  "diff",
  "mermaid",
  "sql",
  "html",
  "css",
  "md",
  "markdown",
  "http"
];

/** Docs whose `js` and `javascript` fences show code that must be JavaScript, with the reason. */
const JAVASCRIPT_ON_PURPOSE: Record<string, string> = {
  "docs/agents/push-notifications.md":
    "the service worker is public/sw.js, which the browser loads as is",
  "docs/think/index.md":
    "the skill runner runs JavaScript only; TypeScript is compiled before the skill is stored",
  "docs/think/lifecycle-hooks.md":
    "Think loads an extension's source as a JavaScript module"
};

const PRONOUN =
  "i|you|we|they|he|she|it|that|there|here|what|who|where|when|how|why|let";
const MODAL = "would|should|could|might|must";
const APOSTROPHE = "['’ʼ]";
const CONTRACTION = new RegExp(
  `\\b(?:[a-z]+n${APOSTROPHE}t|(?:${PRONOUN})${APOSTROPHE}(?:s|re|ve|ll|d|m)|(?:${MODAL})${APOSTROPHE}ve)\\b`,
  "gi"
);

/** "do not" for "don't": the expansions the message suggests for the common ones. */
const EXPANSIONS: Record<string, string> = {
  "can't": "cannot",
  "won't": "will not",
  "shan't": "shall not",
  "let's": "let us",
  "it's": "it is",
  "that's": "that is",
  "there's": "there is",
  "here's": "here is",
  "what's": "what is"
};

function expansion(word: string): string {
  if (EXPANSIONS[word]) return `"${EXPANSIONS[word]}"`;
  if (word.endsWith("n't")) return `"${word.slice(0, -3)} not"`;
  if (word.endsWith("'ve")) return `"${word.slice(0, -3)} have"`;
  return "the words in full";
}

/** The text with its YAML front matter (a leading `---` block) blanked, so line numbers stay. */
function withoutFrontMatter(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return text;
  const close = lines.indexOf("---", 1);
  if (close === -1) return text;
  return lines.map((line, index) => (index <= close ? "" : line)).join("\n");
}

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files("docs/**/*.md")) {
    if (file === "docs/AGENTS.md") continue;
    const markdown = readMarkdown(withoutFrontMatter(ctx.read(file)));
    for (const { line, text } of markdown.prose) {
      for (const match of text.matchAll(CONTRACTION)) {
        const word = match[0].toLowerCase().replace(/[’ʼ]/, "'");
        violations.push({
          file,
          line,
          key: `contraction:${word}`,
          message: `Write ${expansion(word)}, not "${match[0]}": user docs follow the Cloudflare style guide, which has no contractions.`
        });
      }
    }
    for (const { line, language } of markdown.fences) {
      if (TYPESCRIPT.includes(language)) continue;
      if (NOT_PROGRAM_CODE.includes(language)) continue;
      if (
        Object.hasOwn(JAVASCRIPT_ON_PURPOSE, file) &&
        ["js", "javascript"].includes(language)
      ) {
        continue;
      }
      violations.push({
        file,
        line,
        key: `fence:${language}`,
        message: `Write this code example in TypeScript and label the fence \`\`\`ts (or tsx): user docs show every code example in TypeScript. If it is not program code, label it with one of ${NOT_PROGRAM_CODE.filter(Boolean).join(", ")}.`
      });
    }
  }
  return violations;
}

export default {
  name: "docs-style",
  rule: 'In user docs: no contractions (Cloudflare style guide requirement — "do not" not "don\'t"); use TypeScript for all code examples.',
  run,
  selfTest: {
    bad: {
      "docs/agents/a.md": "# A\n\nYou don't need a key.\n",
      "docs/agents/b.md": "# B\n\nIt’s ready.\n",
      "docs/think/c.md": "# C\n\n```js\nexport default {};\n```\n",
      "docs/voice/d.md": "# D\n\n````python\nprint(1)\n````\n",
      "docs/agents/e.md": "# E\n\nYou would've seen it; we should've said.\n",
      "docs/agents/f.md": "# F\n\nDonʼt do that.\n",
      "docs/agents/g.md":
        "---\ntitle: G\n---\n\n# G\n\nIt couldn't be simpler.\n",
      "docs/agents/h.md": "# H\n\n> ```js\n> export default {};\n> ```\n",
      "docs/agents/i.md": "# I\n\n<!--\nhidden\n-->\n\nIt isn't hidden.\n"
    },
    good: {
      "docs/agents/a.md":
        "# A\n\nYou do not need a key. The agent's state, the users' list.\n\n```ts\n// don't\nconst x = `it's`;\n```\n\nSet `don't` in code. <!-- don't -->\n",
      "docs/agents/b.md":
        "# B\n\n```bash\nnpm i agents\n```\n\n```\nplain output, can't\n```\n\n  ```tsx\n  <A />\n  ```\n",
      "docs/AGENTS.md": "Don't hybridise.\n",
      "docs/agents/c.md":
        "---\ntitle: Don't panic\ndescription: |\n  ```js\n  it's fine\n  ```\n---\n\n# C\n\nDo not panic.\n",
      "design/x.md": "It's a design record.\n",
      "docs/agents/d.md":
        "# D\n\n<!--\nDon't publish this note.\n```\n-->\n\nDo not panic.\n\n> ```ts\n> // Don't log this.\n> ```\n",
      // JavaScript on purpose, exempt by name.
      "docs/think/index.md":
        "# Think\n\n```javascript\nexport default async function run() {}\n```\n"
    }
  }
} satisfies Check;
