// Records what a caller of `chat()` heard, as JSON Lines for
// `everystate conform -hidden 6 -trace <run>.jsonl -config RecoveryIncident.cfg RecoveryIncident.tla`.
// Copy to packages/think/src/tests/ and run it with that directory's config:
// it fails on purpose and prints the three runs as its 'Received' value.
// Each run is one line: the turn has ended, and `cb` is the ends the
// callback was given (`onInterrupted`, `onDone`, `onError`), in order.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

type Heard = { interruptedCalls: number; done: boolean; error?: string };
type TestAgent = {
  testChatStalledOnce(afterChunks: number, timeoutMs: number): Promise<Heard>;
  testChatWithErrorUnderStallGuard(timeoutMs: number): Promise<Heard>;
  testChat(text: string): Promise<Heard>;
};

const ends = (heard: Heard) => [
  ...Array.from({ length: heard.interruptedCalls }, () => "interrupted"),
  ...(heard.done ? ["done"] : []),
  ...(heard.error ? ["error"] : [])
];
const line = (action: string, heard: Heard) =>
  JSON.stringify({ action, state: { run: "ended", cb: ends(heard) } });

describe("RecoveryIncident: what a caller of chat() hears", () => {
  it("prints the recorded runs", async () => {
    const fresh = async () =>
      (await getAgentByName(
        (env as unknown as { ThinkTestAgent: DurableObjectNamespace })
          .ThinkTestAgent as never,
        crypto.randomUUID()
      )) as unknown as TestAgent;
    const runs = {
      // The model's call stalls after three chunks; the next attempt finishes the reply.
      "callback-interrupted": line(
        "Complete",
        await (await fresh()).testChatStalledOnce(3, 50)
      ),
      // The model's call fails with an error the turn does not try again after.
      "callback-error": line(
        "LiveFail",
        await (await fresh()).testChatWithErrorUnderStallGuard(5000)
      ),
      "callback-done": line("Complete", await (await fresh()).testChat("hello"))
    };
    expect(JSON.stringify(runs)).toBe("show");
  });
});
