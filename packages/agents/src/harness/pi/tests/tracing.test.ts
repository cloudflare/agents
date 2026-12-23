import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("PiHarness tracing", () => {
  it("traces runs with the object's defaults, writing nothing to the object's storage", async () => {
    const name = crypto.randomUUID();
    const stub = env.PI_TRACING_TEST.getByName(name);
    expect(await stub.prompt("hello")).toBe("done");
    const session = await stub.createSession();
    expect(await stub.prompt("again", session)).toBe("done");

    let spans = await stub.spans();
    for (let i = 0; i < 50 && spans.length < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      spans = await stub.spans();
    }
    const runs = spans.filter((s) => s.name.startsWith("invoke_agent"));
    expect(runs.map((s) => s.name)).toEqual([
      "invoke_agent PiTracingTestObject",
      "invoke_agent PiTracingTestObject"
    ]);
    // pi's session ID for each conversation: one per session, on its chats too.
    const ids = runs.map((s) => s.attributes["gen_ai.conversation.id"]);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(2);
    for (const chat of spans.filter((s) => s.name.startsWith("chat")))
      expect(chat.attributes["gen_ai.conversation.id"]).toBe(
        runs.find((run) => run.traceId === chat.traceId)?.attributes[
          "gen_ai.conversation.id"
        ]
      );
    for (const run of runs) {
      expect(run.attributes["gen_ai.agent.id"]).toBe(name);
      // The tracing option's ladder applies.
      expect(run.attributes["gen_ai.input.messages"]).toBeUndefined();
    }
    expect(spans.filter((s) => s.name.startsWith("chat"))).toHaveLength(2);
    expect(await stub.tracingKeys()).toEqual([]);
  });

  it("keeps what identifyTool said of a call the object restarted during", async () => {
    const stub = env.PI_TRACING_TEST.getByName(crypto.randomUUID());
    await stub.park();
    expect(await stub.tracingKeys()).toHaveLength(1);
    await evictDurableObject(stub);

    // The new instance's identifyTool knows nothing of the call.
    await stub.abort();
    let tool = undefined;
    for (let i = 0; i < 50 && !tool; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      tool = (await stub.spans()).find((s) =>
        s.name.startsWith("execute_tool")
      );
    }
    expect(tool?.name).toBe("execute_tool lot.park");
    expect(tool?.attributes).toMatchObject({
      "gen_ai.tool.name": "lot.park",
      "gen_ai.tool.type": "extension",
      "error.type": "aborted"
    });
    expect(await stub.tracingKeys()).toEqual([]);
  });

  it("names runs with the agentName option", async () => {
    const stub = env.PI_TRACING_TEST.getByName(`named:${crypto.randomUUID()}`);
    expect(await stub.prompt("hello")).toBe("done");
    let spans = await stub.spans();
    for (let i = 0; i < 50 && spans.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      spans = await stub.spans();
    }
    const run = spans.find((s) => s.name.startsWith("invoke_agent"));
    expect(run?.name).toBe("invoke_agent Support");
    const chat = spans.find((s) => s.name.startsWith("chat"));
    expect(chat?.attributes["gen_ai.agent.name"]).toBe("Support");
  });

  it("doesn't hold the wake job while spans are exported", async () => {
    const stub = env.PI_TRACING_TEST.getByName(`hung:${crypto.randomUUID()}`);
    expect(await stub.prompt("hello")).toBe("done");
    expect(await stub.wakeReturnsWithin(500)).toBe(true);
  });

  describe("with a factory that doesn't pass its options through instrument", () => {
    afterEach(() => vi.restoreAllMocks());

    it("warns that nothing is traced, and runs untraced", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const stub = env.PI_TRACING_TEST.getByName(`raw:${crypto.randomUUID()}`);
      expect(await stub.prompt("hello")).toBe("done");
      expect(await stub.spans()).toEqual([]);
      const messages = warn.mock.calls.map((args) => String(args[0]));
      expect(
        messages.filter((m) => m.includes("did not pass its options through"))
      ).toHaveLength(1);
      // It passed onWake itself, so that warning doesn't fire.
      expect(messages.filter((m) => m.includes("onWake"))).toEqual([]);
    });
  });
});
