/**
 * The interface between the conventions runner (`run.ts`) and its checks
 * (`checks/*.ts`). Each check file default-exports one `Check`.
 */

export interface Violation {
  /** Path relative to the repository root. */
  file: string;
  /** 1-indexed, when the violation is at a line. */
  line?: number;
  /** What is wrong and what to do instead. */
  message: string;
}

export interface Context {
  /**
   * Tracked files, plus untracked files that git does not ignore, that match
   * any of the globs (`path.matchesGlob`); every file when there are none.
   */
  files(...globs: string[]): string[];
  exists(path: string): boolean;
  read(path: string): string;
}

export interface Check {
  /** kebab-case, as reported with each violation. */
  name: string;
  run(ctx: Context): Violation[];
  /** In-memory trees, path to contents: `bad` must yield a violation, `good` none. */
  selfTest: { bad: Record<string, string>; good: Record<string, string> };
}
