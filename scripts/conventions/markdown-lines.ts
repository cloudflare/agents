/**
 * A line-level reading of Markdown for the checks of `docs/` and `design/`:
 * which lines are prose and which are inside a code fence, the language of
 * each fence, the headings, and the link targets in prose. Not a full
 * Markdown parser: enough for the rules the checks state, and tested by
 * their self-tests.
 */

export interface Fence {
  /** 1-indexed line of the opening marker. */
  line: number;
  /** The info string's first word, lowercased; "" when the fence has none. */
  language: string;
}

export interface ProseLine {
  /** 1-indexed. */
  line: number;
  /** The line with inline code spans and HTML comments removed. */
  text: string;
}

export interface Heading {
  line: number;
  level: number;
  text: string;
}

export interface Link {
  line: number;
  /** The target as written: a URL, a path, or an `#anchor`. */
  target: string;
}

export interface MarkdownLines {
  fences: Fence[];
  prose: ProseLine[];
  headings: Heading[];
  links: Link[];
}

// A fence may sit inside a blockquote: `> ```ts`.
const FENCE = /^(?:\s*>)*\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const INLINE_LINK = /\]\(\s*<?([^)\s>]+)>?/g;
const REFERENCE_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/;
const HTML_ATTRIBUTE = /\b(?:href|src)="([^"]+)"/g;

export function readMarkdown(text: string): MarkdownLines {
  const result: MarkdownLines = {
    fences: [],
    prose: [],
    headings: [],
    links: []
  };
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
      result.fences.push({ line, language: fence[2].toLowerCase() });
      continue;
    }
    let prose = raw.replace(HTML_COMMENT, "");
    const start = prose.indexOf("<!--");
    if (start !== -1) {
      comment = true;
      prose = prose.slice(0, start);
    }
    prose = prose.replace(INLINE_CODE, "");
    result.prose.push({ line, text: prose });
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(prose);
    if (heading) {
      result.headings.push({
        line,
        level: heading[1].length,
        text: heading[2]
      });
    }
    for (const match of prose.matchAll(INLINE_LINK)) {
      result.links.push({ line, target: match[1] });
    }
    for (const match of prose.matchAll(HTML_ATTRIBUTE)) {
      result.links.push({ line, target: match[1] });
    }
    const definition = REFERENCE_DEFINITION.exec(prose);
    if (definition) result.links.push({ line, target: definition[1] });
  }
  return result;
}
