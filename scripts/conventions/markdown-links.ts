/**
 * The link targets in a Markdown file's prose, for the docs checks: inline
 * links, reference definitions and HTML `href`/`src` attributes, skipping
 * code fences (also inside blockquotes), inline code and HTML comments. Not
 * a full Markdown parser: a link whose target starts on the next line is
 * missed.
 */

export interface Link {
  /** 1-indexed. */
  line: number;
  /** The target as written: a URL, a path, or an `#anchor`. */
  target: string;
}

// A fence may sit inside a blockquote (`> ```ts`) or open a list item
// (`- ```ts`).
const FENCE = /^(?:\s*>)*\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})\s*([^\s`]*)/;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const INLINE_LINK = /\]\(\s*<?([^)\s>]+)>?/g;
const REFERENCE_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/;
const HTML_ATTRIBUTE = /\b(?:href|src)="([^"]+)"/g;

export function markdownLinks(text: string): Link[] {
  const links: Link[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let open: { char: string; length: number } | undefined;
  // Inside an HTML comment that began on an earlier line.
  let comment = false;
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    let raw = lines[index];
    if (comment) {
      const end = raw.indexOf("-->");
      if (end === -1) continue;
      comment = false;
      raw = raw.slice(end + 3);
    }
    const fence = FENCE.exec(raw);
    if (open) {
      if (
        fence &&
        fence[1][0] === open.char &&
        fence[1].length >= open.length &&
        fence[2] === ""
      ) {
        open = undefined;
      }
      continue;
    }
    if (fence) {
      open = { char: fence[1][0], length: fence[1].length };
      continue;
    }
    let prose = raw.replace(HTML_COMMENT, "");
    const start = prose.indexOf("<!--");
    if (start !== -1) {
      comment = true;
      prose = prose.slice(0, start);
    }
    prose = prose.replace(INLINE_CODE, "");
    for (const match of prose.matchAll(INLINE_LINK)) {
      links.push({ line, target: match[1] });
    }
    for (const match of prose.matchAll(HTML_ATTRIBUTE)) {
      links.push({ line, target: match[1] });
    }
    const definition = REFERENCE_DEFINITION.exec(prose);
    if (definition) links.push({ line, target: definition[1] });
  }
  return links;
}

/**
 * The code in a Markdown file, line by line: each line of a code fence, and
 * each inline code span outside one.
 */
export function markdownCode(text: string): { line: number; code: string }[] {
  const found: { line: number; code: string }[] = [];
  let open: { char: string; length: number } | undefined;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const fence = FENCE.exec(raw);
    if (open) {
      const closes =
        fence?.[1][0] === open.char &&
        fence[1].length >= open.length &&
        fence[2] === "";
      if (closes) open = undefined;
      else found.push({ line, code: raw });
    } else if (fence) {
      open = { char: fence[1][0], length: fence[1].length };
    } else {
      for (const [span, ticks] of raw.matchAll(INLINE_CODE)) {
        found.push({ line, code: span.slice(ticks.length, -ticks.length) });
      }
    }
  });
  return found;
}
