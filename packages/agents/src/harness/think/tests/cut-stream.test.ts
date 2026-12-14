import { env } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ThinkHarnessTestObject } from "./worker";
import { REAL_PROVIDER_URL } from "./worker";

// Issue #2704: a provider whose response body just ends, with no finish
// chunk, no `[DONE]`, no error and no abort. The model clients are the real
// ones (the OpenAI adapter, and this package's `createAI`); only the HTTP
// server they call is faked.

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const PROVIDERS = {
  openai: `${REAL_PROVIDER_URL}/chat/completions`,
  createAI:
    "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/v1/chat/completions",
  "createAI with fallback":
    "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/v1/chat/completions"
} as const;
type Provider = keyof typeof PROVIDERS;

type Delta = Record<string, unknown>;
/** One chat-completions stream event. */
const event = (delta: Delta, finish?: string) =>
  JSON.stringify({
    choices: [{ delta, finish_reason: finish ?? null, index: 0 }],
    created: 1,
    id: "chatcmpl-1",
    model: "gpt-test",
    object: "chat.completion.chunk"
  });
const role = event({ content: "", role: "assistant" });
const say = (text: string) => event({ content: text });
const callStart = event({
  tool_calls: [
    {
      function: { arguments: "", name: "multiply" },
      id: "call_1",
      index: 0,
      type: "function"
    }
  ]
});
const callInput = (input: string) =>
  event({ tool_calls: [{ function: { arguments: input }, index: 0 }] });
const DONE = "[DONE]";

/** A reply the provider finished: its events, then `[DONE]`. */
const whole = (...events: string[]) => [...events, DONE];

/**
 * Answer the provider's calls with `replies`, in order: each is the list of
 * its stream's events, and the body closes after the last one. Returns the
 * number of calls made so far.
 */
function answer(provider: Provider, replies: string[][]): () => number {
  let calls = 0;
  server.use(
    http.post(PROVIDERS[provider], () => {
      const events =
        replies[calls] ?? whole(role, say("unexpected"), event({}, "stop"));
      calls += 1;
      return new HttpResponse(
        events.map((data) => `data: ${data}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" }, status: 200 }
      );
    })
  );
  return () => calls;
}

function fresh(provider: Provider): DurableObjectStub<ThinkHarnessTestObject> {
  const stub = env.THINK_HARNESS_TEST.getByName(crypto.randomUUID());
  void stub.useRealProvider(provider);
  return stub;
}

for (const provider of Object.keys(PROVIDERS) as Provider[]) {
  describe(`a response body that ends early, read by ${provider}`, () => {
    it("recovers a reply cut mid-text, and keeps what streamed", async () => {
      const calls = answer(provider, [
        [role, say("partial ")],
        whole(role, say("continued"), event({}, "stop"))
      ]);
      const stub = fresh(provider);
      const receipt = await stub.submit("hello");
      expect((await stub.wait(receipt.operationId)).status).toBe("done");
      expect((await stub.messages())[1]).toMatch(
        /^assistant: partial +continued$/
      );
      expect(calls()).toBe(2);
    });

    it("does not run a tool again when the step after its result is cut", async () => {
      const calls = answer(provider, [
        whole(
          role,
          callStart,
          callInput('{"value":2}'),
          event({}, "tool_calls")
        ),
        [role, say("partial ")],
        whole(role, say("continued"), event({}, "stop"))
      ]);
      const stub = fresh(provider);
      const receipt = await stub.submit("hello");
      expect((await stub.wait(receipt.operationId)).status).toBe("done");
      expect(await stub.multiplyRuns()).toBe(1);
      expect((await stub.messages())[1]).toMatch(
        /^assistant: *\[multiply output-available\] partial +continued$/
      );
      expect(calls()).toBe(3);
    });

    it("settles a tool call cut inside its input as interrupted, and does not run the tool", async () => {
      const calls = answer(provider, [
        [role, callStart, callInput('{"val')],
        whole(role, say("after"), event({}, "stop"))
      ]);
      const stub = fresh(provider);
      const receipt = await stub.submit("hello");
      expect((await stub.wait(receipt.operationId)).status).toBe("done");
      expect(await stub.multiplyRuns()).toBe(0);
      const reply = (await stub.messages())[1];
      expect(reply).toContain("[multiply output-error]");
      expect(reply).toContain("after");
      expect(calls()).toBe(2);
    });

    it("completes a reply the provider finished, in one call", async () => {
      const calls = answer(provider, [
        whole(role, say("whole"), event({}, "stop"))
      ]);
      const stub = fresh(provider);
      const receipt = await stub.submit("hello");
      expect((await stub.wait(receipt.operationId)).status).toBe("done");
      expect((await stub.messages())[1]).toBe("assistant: whole");
      expect(calls()).toBe(1);
    });

    it("completes a reply the provider finished with a reason of its own, in one call", async () => {
      const calls = answer(provider, [
        whole(role, say("whole"), event({}, "some_provider_reason"))
      ]);
      const stub = fresh(provider);
      const receipt = await stub.submit("hello");
      expect((await stub.wait(receipt.operationId)).status).toBe("done");
      expect((await stub.messages())[1]).toBe("assistant: whole");
      expect(calls()).toBe(1);
    });
  });
}

describe("a response body that ends before any output, read by openai", () => {
  it("recovers a reply cut right after its step started", async () => {
    const calls = answer("openai", [
      [role],
      whole(role, say("answered"), event({}, "stop"))
    ]);
    const stub = fresh("openai");
    const receipt = await stub.submit("hello");
    expect((await stub.wait(receipt.operationId)).status).toBe("done");
    expect((await stub.messages())[1]).toBe("assistant: answered");
    expect(calls()).toBe(2);
  });
});
