/**
 * An RFC in `design/` is a point-in-time decision record, and the file name
 * says which documents are RFCs: `design/rfc-<name>.md`. Each starts with a
 * `Status: proposed | accepted | rejected` line (before its first `##`
 * section; text may follow the value; `**Status:** accepted` and
 * `> Status: accepted` count too) and has a `##` section for the
 * problem, the proposal, the alternatives and the decision. A design
 * record whose title starts with "RFC" or whose status is one of the three
 * is named with the `rfc-` prefix.
 *
 * A section counts when a level-2 heading contains its word: "problem";
 * "proposal" or "design"; "alternative(s)"; "decision(s)".
 *
 * The RFCs in `WRITTEN_BEFORE_THE_FORMAT` are exempt: they are historical
 * records and are not rewritten. A new RFC follows the format.
 *
 * Baseline keys: `status`, `section:<problem|proposal|alternatives|decision>`,
 * `prefix`.
 */
import { readMarkdown } from "../markdown-lines.ts";
import type { Check, Context, Violation } from "../types.ts";

/** `Status: x`, `**Status:** x`, `**Status**: x`, `> Status: x`; group 1 is the value. */
const STATUS_LINE =
  /^(?:>\s*)*(?:\*\*|__)?Status(?:\*\*|__)?:(?:\*\*|__)?\s*(.*)$/;
const DECISION = /^(?:\*\*|__)?(proposed|accepted|rejected)\b/;

/** The value of a status line, or undefined when the line is not one. */
function statusValue(prose: string): string | undefined {
  return STATUS_LINE.exec(prose.trim())?.[1];
}

const SECTIONS = [
  {
    name: "problem",
    heading: /\bproblem\b/i,
    write: '"## The problem": what we need to solve'
  },
  {
    name: "proposal",
    heading: /\b(proposal|design)\b/i,
    write: '"## The proposal": what we want to do'
  },
  {
    name: "alternatives",
    heading: /\balternatives?\b/i,
    write:
      '"## The alternatives": what else we considered and why we did not choose it'
  },
  {
    name: "decision",
    heading: /\bdecisions?\b/i,
    write:
      '"## The decision": what was decided (filled in after discussion; until then say it is open)'
  }
];

/**
 * RFCs written before the RFC format; historical records are not rewritten.
 */
const WRITTEN_BEFORE_THE_FORMAT = new Set([
  "design/rfc-ai-chat-maintenance.md",
  "design/rfc-chat-recovery-foundation-progress.md",
  "design/rfc-codex-harness-capability.md",
  "design/rfc-cold-rpc-initialization.md",
  "design/rfc-durable-object-lifecycle.md",
  "design/rfc-fibers.md",
  "design/rfc-streams.md",
  "design/rfc-sub-agent-routing.md",
  "design/rfc-think-actions.md",
  "design/rfc-think-channels.md",
  "design/rfc-think-multi-session.md",
  "design/rfc-think-voice.md",
  "design/rfc-user-chat-durable-objects.md"
]);

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files("design/*.md")) {
    const text = ctx.read(file);
    const markdown = readMarkdown(text);
    const firstSection =
      markdown.headings.find((heading) => heading.level === 2)?.line ??
      Number.POSITIVE_INFINITY;
    const statusLine = markdown.prose.find(
      ({ line, text: prose }) =>
        line < firstSection && statusValue(prose) !== undefined
    );
    const status = statusLine && statusValue(statusLine.text);
    const isRfc = /^design\/rfc-[^/]+\.md$/.test(file);
    if (isRfc && WRITTEN_BEFORE_THE_FORMAT.has(file)) continue;

    if (!isRfc) {
      const title = markdown.headings.find((heading) => heading.level === 1);
      const decisionStatus = status !== undefined && DECISION.test(status);
      if (/^RFC\b/i.test(title?.text ?? "") || decisionStatus) {
        violations.push({
          file,
          line: decisionStatus ? statusLine?.line : title?.line,
          key: "prefix",
          message:
            "Name this RFC design/rfc-<name>.md: RFCs are point-in-time decision records, and the rfc- prefix is what tells them from the living design docs (a design doc's status is not proposed, accepted or rejected)."
        });
      }
      continue;
    }

    if (status === undefined || !DECISION.test(status)) {
      const found = (status ?? "").split(/[\s(—–.,;:]/)[0].replace(/\W+$/, "");
      violations.push({
        file,
        line: statusLine?.line ?? 1,
        key: "status",
        message: statusLine
          ? `${found ? `This RFC's status "${found}" is not` : "This RFC's status line has no value; make it"} one of proposed, accepted or rejected${found ? ": make the value one of them" : ""} (an RFC that shipped was accepted) and keep any detail after it, as in "Status: accepted, shipped as …".`
          : 'Add a status line at the top of this RFC, before its first "##" section: "Status: proposed", "Status: accepted" or "Status: rejected".'
      });
    }
    const headings = markdown.headings.filter((heading) => heading.level === 2);
    for (const section of SECTIONS) {
      if (headings.some((heading) => section.heading.test(heading.text))) {
        continue;
      }
      violations.push({
        file,
        key: `section:${section.name}`,
        message: `Add a section ${section.write}. Every RFC has a level-2 section for the problem, the proposal, the alternatives and the decision.`
      });
    }
  }
  return violations;
}

export default {
  name: "design-rfc-format",
  rule: "RFCs are named with an rfc- prefix, include a status line at the top (Status: proposed | accepted | rejected), then cover the problem, the proposal, the alternatives and the decision.",
  run,
  selfTest: {
    bad: {
      "design/rfc-a.md":
        "# RFC: A\n\nStatus: shipped\n\n## The problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n",
      "design/rfc-b.md":
        "# RFC: B\n\n## The problem\n\nStatus: accepted\n\n## Proposal\n",
      "design/c.md": "# RFC: C\n\nStatus: proposed\n",
      "design/d.md": "# D\n\nStatus: accepted\n\n## How it works\n",
      "design/rfc-e.md":
        "# RFC: E\n\n**Status:** shipped\n\n## The problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n",
      "design/f.md": "# F\n\n> **Status:** proposed\n\n## How it works\n"
    },
    good: {
      // Written before the format: exempt by name.
      "design/rfc-fibers.md": "# RFC: Fibers\n\nStatus: shipped\n",
      "design/rfc-a.md":
        "# RFC: A\n\n> A note.\n\nStatus: accepted — implemented in #1.\n\n## The problem\n\n## The design\n\n## Alternatives considered\n\n### Option B\n\n## Decision\n",
      "design/rfc-b.md":
        "Status: proposed (spike)\n\n# RFC: B\n\n## Problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n\n```\n## not a heading\n```\n",
      "design/c.md":
        "# C\n\n**Status:** experimental (`agents/c`)\n\n## How it works\n",
      "design/d.md": "# D\n\nStatus: implemented.\n",
      "design/rfc-e.md":
        "# RFC: E\n\n**Status:** accepted (shipped)\n\n## The problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n",
      "design/rfc-f.md":
        "# RFC: F\n\n> Status: rejected\n\n## The problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n",
      "design/rfc-g.md":
        "# RFC: G\n\n**Status**: proposed\n\n## The problem\n\n## The proposal\n\n## The alternatives\n\n## The decision\n",
      "design/AGENTS.md":
        "# AGENTS.md — design/\n\n```\nStatus: proposed | accepted | rejected\n```\n"
    }
  }
} satisfies Check;
