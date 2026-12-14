/**
 * The one rule for a chat turn that fails after it was stopped, for every
 * kind of turn in `@cloudflare/ai-chat` and `@cloudflare/think`.
 *
 * A stop aborts the turn's signal: `abortRequest(id, reason)`, a client's
 * cancel, the `signal` a caller passed to `saveMessages`, `continueLastTurn`
 * or `chat()`, a cancelled agent-tool run. Whatever is waiting on that
 * signal then fails, and it fails with the abort's reason: a provider call
 * rejects with `"my reason"` or with the caller's `Error`, not with an
 * `AbortError`. Deciding "stopped or failed" from the thrown value would
 * report a stop that carries a reason as an error, and only when the
 * failure wins the race against the next chunk.
 *
 * So the signal decides. A turn whose own signal aborted was stopped, and
 * ends `aborted` whatever it threw: no error hook, no error frame, no
 * `onError` to an RPC caller. The reason stays the abort's reason.
 *
 * The stall watchdog also aborts the signal, to free a hung provider call.
 * That is the runtime's abort and not a stop: chat recovery continues the
 * turn. It aborts with a {@link ChatStreamStalledError}, which is how it is
 * told apart.
 *
 * @internal Sibling-package support for `@cloudflare/ai-chat` and
 * `@cloudflare/think`, not a public API.
 */

import { TaskCancellation } from "../tasks/replay";

/**
 * The abort controllers of a chat's requests, by request id. A turn takes
 * its controller when it starts and deletes it when it ends.
 *
 * @internal
 */
export type TurnAborts = Map<string, AbortController>;

/**
 * The abort signal of request `requestId`, made on first ask, so a stop
 * that lands before the turn starts still reaches it.
 *
 * @internal
 */
export function turnSignal(aborts: TurnAborts, requestId: string): AbortSignal {
  let controller = aborts.get(requestId);
  if (!controller) aborts.set(requestId, (controller = new AbortController()));
  return controller.signal;
}

/** An abort reason as text, or `null` when none was given. */
export function abortReasonText(reason: unknown): string | null {
  if (reason === undefined || reason === null) return null;
  // The chat module stops a turn with a `TaskCancellation`.
  if (reason instanceof TaskCancellation) return reason.reason ?? null;
  return reason instanceof Error ? reason.message : String(reason);
}
