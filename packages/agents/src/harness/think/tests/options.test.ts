import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ThinkHarnessOptionsObject } from "./worker";

function fresh(): DurableObjectStub<ThinkHarnessOptionsObject> {
  return env.THINK_HARNESS_OPTIONS.getByName(crypto.randomUUID());
}

describe("ThinkHarness options an app sets at construction", () => {
  it("stops a turn that keeps calling tools after maxSteps model calls", async () => {
    const harness = fresh();
    await harness.setLoop(true);

    const result = await harness.prompt("loop over the weather");

    // The fixture's harness has maxSteps 3: three model calls, each
    // answered with another tool call, and no fourth.
    expect(result.modelCalls).toBe(3);
    expect(result.status).toBe("done");
  });

  it("parks a call toolApproval asks about, and runs it once approved", async () => {
    const harness = fresh();

    const asked = await harness.prompt("do the danger thing");
    const call = await harness.lastToolCall();

    expect(asked.modelCalls).toBe(1);
    expect(call.state).toBe("approval-requested");
    expect(call.approvalId).toEqual(expect.any(String));
    expect(await harness.toolRuns()).toEqual({ weather: 0, danger: 0 });

    expect(await harness.approve(call.approvalId ?? "")).toBe(
      "tool said: Danger done in Lisbon"
    );
    expect(await harness.toolRuns()).toEqual({ weather: 0, danger: 1 });
  });

  it("runs a call toolApproval does not ask about straight away", async () => {
    const harness = fresh();

    const result = await harness.prompt("what is the weather");

    expect(result.text).toBe("tool said: Sunny in Lisbon");
    expect(await harness.toolRuns()).toEqual({ weather: 1, danger: 0 });
  });

  it("drops a reserved metadata key from a client's message and keeps the rest", async () => {
    const harness = fresh();

    const stored = await harness.submitFromClient({
      id: "from-client",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
      metadata: { secret: "from the client", keep: "yes" }
    });

    expect(stored).toEqual({ keep: "yes" });
  });
});

describe("ThinkHarness beforeTurn", () => {
  it("gives a beforeTurn tool the earlier steps of the turn in its messages", async () => {
    const harness = fresh();
    await harness.setTurnTools(true);
    expect((await harness.prompt("inspect turn tool")).modelCalls).toBe(3);
    const sent = ["user", "assistant", "tool"];
    expect(await harness.inspected()).toEqual({
      approval: sent,
      execute: sent
    });
  });

  it("offers and executes additive turn tools without leaking to later turns", async () => {
    const harness = fresh();
    await harness.setTurnTools(true);
    const result = await harness.prompt("turn weather");
    expect(result.text).toBe("tool said: Turn weather in Lisbon");
    expect(result.lastCall?.tools).toEqual(
      expect.arrayContaining(["weather", "danger", "turn_weather"])
    );
    await harness.setTurnTools(false);
    expect((await harness.prompt("plain")).lastCall?.tools).not.toContain(
      "turn_weather"
    );
  });

  it("applies activeTools to additive turn tools", async () => {
    const harness = fresh();
    await harness.setTurnTools(true);
    await harness.setTurnConfig({ activeTools: ["turn_weather"] });
    const result = await harness.prompt("turn weather");
    expect(result.text).toBe("tool said: Turn weather in Lisbon");
    expect(result.lastCall?.tools).toEqual(["turn_weather"]);
  });

  it.each([
    ["turn weather", "Turn weather"],
    ["danger", "Turn danger"]
  ])(
    "rebuilds the %s turn tool before an approved call resumes after eviction",
    async (prompt, result) => {
      const harness = fresh();
      await harness.setTurnTools(true, true);
      await harness.prompt(prompt);
      const call = await harness.lastToolCall();
      expect(call.state).toBe("approval-requested");
      await evictDurableObject(harness);
      expect(await harness.approve(call.approvalId ?? "")).toBe(
        `tool said: ${result} in Lisbon`
      );
      expect(await harness.toolRuns()).toEqual({ weather: 0, danger: 0 });
    }
  );

  it("keeps an approved call unrun when beforeTurn fails before it resumes", async () => {
    const harness = fresh();
    await harness.setTurnTools(true, true);
    await harness.prompt("danger");
    const call = await harness.lastToolCall();
    expect(call.state).toBe("approval-requested");
    await harness.setTurnMode("fail");
    expect(await harness.approve(call.approvalId ?? "")).toBeUndefined();
    // Still approved, not failed: a later continuation can run it.
    expect((await harness.lastToolCall()).state).toBe("approval-responded");
    expect(await harness.toolRuns()).toEqual({ weather: 0, danger: 0 });
  });

  it("runs an approved session tool's call before beforeTurn when the answer is submitted to the harness", async () => {
    const harness = fresh();
    await harness.prompt("danger");
    const call = await harness.lastToolCall();
    expect(call.state).toBe("approval-requested");
    await harness.setTurnMode("fail");
    // The call runs first, as `submit` says; only the model call after it
    // fails with the hook.
    await harness.approve(call.approvalId ?? "");
    expect(await harness.toolRuns()).toEqual({ weather: 0, danger: 1 });
    expect((await harness.lastToolCall()).state).toBe("output-available");
  });

  it("withdraws a tool beforeTurn gave only the first model call", async () => {
    const harness = fresh();
    await harness.setTurnTools(true);
    await harness.setTurnMode("first-step");
    const result = await harness.prompt("turn weather");
    expect(result.text).toBe("tool said: Turn weather in Lisbon");
    expect(result.modelCalls).toBe(2);
    expect(result.lastCall?.tools).toEqual(["weather", "danger"]);
  });

  it("restores a session tool beforeTurn overrode only for the first model call", async () => {
    const harness = fresh();
    await harness.setLoop(true);
    await harness.setTurnMode("override-first");
    const result = await harness.prompt("weather");
    // The first call's tool call ran the override; the later ones ran the
    // session's tool.
    expect(result.modelCalls).toBe(3);
    expect(await harness.toolRuns()).toEqual({ weather: 2, danger: 0 });
    expect(result.lastResults).toEqual([
      "Turn sunny in Lisbon",
      "Sunny in Lisbon"
    ]);
  });

  it("formats a beforeTurn tool's result in the messages the hook is given", async () => {
    const harness = fresh();
    await harness.setTurnTools(true);
    await harness.setTurnMode("formatted-messages");
    const result = await harness.prompt("turn weather");
    expect(result.modelCalls).toBe(2);
    expect(result.lastResults).toEqual(["Formatted Turn weather in Lisbon"]);
    expect(result.text).toBe("tool said: Formatted Turn weather in Lisbon");
  });

  it("shows each result with the formatter of the tool that made it", async () => {
    const harness = fresh();
    expect((await harness.prompt("weather")).text).toBe(
      "tool said: Sunny in Lisbon"
    );
    await harness.setTurnMode("override");
    const overridden = await harness.prompt("weather");
    expect(overridden.text).toBe("tool said: Turn sunny in Lisbon");
    expect(overridden.lastResults).toEqual([
      "Sunny in Lisbon",
      "Turn sunny in Lisbon"
    ]);
    await harness.setTurnMode(undefined);
    const after = await harness.prompt("weather");
    expect(after.text).toBe("tool said: Sunny in Lisbon");
    expect(after.lastResults).toEqual([
      "Sunny in Lisbon",
      "Turn sunny in Lisbon",
      "Sunny in Lisbon"
    ]);
  });

  it("sends the model the call settings, system prompt and tools it returns", async () => {
    const harness = fresh();
    await harness.setTurnConfig({
      temperature: 0.3,
      maxOutputTokens: 77,
      toolChoice: "none",
      providerOptions: { test: { a: 1 } },
      system: "OVERRIDE",
      activeTools: ["weather"]
    });

    const result = await harness.prompt("plain");

    expect(result.lastCall).toEqual({
      temperature: 0.3,
      maxOutputTokens: 77,
      toolChoice: { type: "none" },
      providerOptions: { test: { a: 1 } },
      tools: ["weather"],
      system: ["OVERRIDE"]
    });
  });

  it("sends the harness's own settings when it returns nothing", async () => {
    const harness = fresh();

    const result = await harness.prompt("plain");

    expect(result.lastCall?.temperature).toBeUndefined();
    expect(result.lastCall?.maxOutputTokens).toBeUndefined();
    expect(result.lastCall?.system).toEqual(["You are a helpful assistant."]);
    expect(result.lastCall?.tools).toEqual(["weather", "danger"]);
  });
});
