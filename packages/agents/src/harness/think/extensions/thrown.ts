/**
 * What a tool's `execute` threw, kept beside the failed outcome a runtime
 * in this isolate returned. The outcome itself is the error's text: that
 * is what is stored, and what crosses a boundary. The thrown value is for
 * a hook in the same isolate (`afterToolCall`'s `error`).
 */
import type { ToolOutcome } from "./types";

const thrown = new WeakMap<object, unknown>();

/** @internal Remember what `outcome`'s tool threw. */
export function noteThrown(outcome: ToolOutcome, error: unknown): void {
  thrown.set(outcome, error);
}

/**
 * @internal What the tool threw, whatever its type, or `undefined` for an
 * outcome that crossed a boundary (or did not fail by a throw).
 */
export function thrownOf(
  outcome: ToolOutcome
): { readonly value: unknown } | undefined {
  return thrown.has(outcome) ? { value: thrown.get(outcome) } : undefined;
}
