/**
 * The interface between the conventions runner (`run.ts`) and its checks
 * (`checks/*.ts`). Each check file default-exports one `Check`.
 */

export interface Violation {
  /** Path relative to the repository root. */
  file: string;
  /** 1-indexed, when the violation is at a line. Never part of the baseline key. */
  line?: number;
  /** What is wrong and what to do instead, in one sentence. */
  message: string;
  /** Distinguishes several violations in one file in the baseline. Stable across edits (a name, not a line number). */
  key?: string;
}

export interface Context {
  /** Tracked files plus untracked files that are not ignored, matching any of the globs. */
  files(...globs: string[]): string[];
  exists(path: string): boolean;
  read(path: string): string;
  /** Parses JSON with comments and trailing commas (wrangler.jsonc, tsconfig.json). */
  readJsonc(path: string): unknown;
}

export interface Check {
  /** kebab-case; also the baseline key and the name used in commit messages. */
  name: string;
  /** One sentence: the rule, as the prose it replaced stated it. */
  rule: string;
  run(ctx: Context): Violation[] | Promise<Violation[]>;
  /** In-memory trees: `bad` must yield at least one violation, `good` none. */
  selfTest: { bad: Record<string, string>; good: Record<string, string> };
}
