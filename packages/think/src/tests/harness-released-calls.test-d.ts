/**
 * Calls an app makes on the released Think that must compile against the
 * harness-backed Think too, found by compiling the repo's examples against
 * it (H11 6.2).
 *
 * Checked by the typecheck script, not vitest.
 */

import { Think } from "../think";

declare const agent: Think<Cloudflare.Env>;

// examples/chat-sdk-messenger: a stop with its reason.
agent.cancelChat("request-id", "the webhook failed");

// The released `inspectAgentToolRun` takes `{ reconcile: false }`: a parent
// that only wants the stored state asks for it this way.
void agent.inspectAgentToolRun("run-id", { reconcile: false });

// The released `tailAgentToolRun` is typed as a stream of the chunks it
// carries: a parent reads each value's `sequence` and `body`.
declare const tail: Awaited<ReturnType<typeof agent.tailAgentToolRun>>;
void (async () => {
  const { value } = await tail.getReader().read();
  const sequence: number | undefined = value?.sequence;
  const body: string | undefined = value?.body;
  void sequence;
  void body;
})();
