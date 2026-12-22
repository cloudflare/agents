import { AsyncLocalStorage } from "node:async_hooks";

type InContext = <R>(fn: () => R) => R;

/** The anchor a piece of work runs under, and the contexts around it. */
export type AnchorScope = {
  /** The anchor's body settled, and the anchor ended with it. */
  ended: boolean;
  /** Runs a function in the context the anchor was opened in. */
  readonly outer: InContext;
  /** Runs a function in the context the outermost anchor was opened in. */
  readonly root: InContext;
};

export const anchorScope = new AsyncLocalStorage<AnchorScope>();

/**
 * Runs `fn` outside every anchor, in the Worker's own context. Exporting is
 * the Worker's work, not the agent's: a binding call made under an anchor
 * would show up in the trace as part of the agent span it exports.
 */
export function outsideAnchors<R>(fn: () => R): R {
  const scope = anchorScope.getStore();
  if (scope === undefined) return fn();

  return scope.root(fn);
}
