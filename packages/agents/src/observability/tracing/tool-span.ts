/**
 * What a tool's `execute` and its `execute_tool` span tell each other while
 * the tool runs, so code the tool calls (the MCP client) can describe its
 * work on the span without knowing which tracer opened it.
 *
 * @internal
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSpan } from "./tracer";

const toolSpan = new AsyncLocalStorage<AgentSpan>();
const claimed = new WeakSet<AgentSpan>();

/** Runs `run`, a tool's work, with `span` as its `execute_tool` span. */
export function runInToolSpan<T>(span: AgentSpan, run: () => T): T {
  return toolSpan.run(span, run);
}

/**
 * The `execute_tool` span of the tool that is running, to the first caller
 * only: a span describes one request, so a tool that makes several records
 * its first.
 */
export function claimToolSpan(): AgentSpan | undefined {
  const span = toolSpan.getStore();
  if (span === undefined || claimed.has(span)) return undefined;
  claimed.add(span);
  return span;
}

const errorTypes = new WeakMap<object, string>();

/**
 * Gives `error` the `error.type` a span it fails records, for an error whose
 * class says little: an MCP tool's `isError` result, a JSON-RPC error.
 */
export function setErrorType(error: unknown, type: string): void {
  if (typeof error === "object" && error !== null) errorTypes.set(error, type);
}

/** The `error.type` {@link setErrorType} gave `error`, if any. */
export function errorTypeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? errorTypes.get(error)
    : undefined;
}
