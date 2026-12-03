import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { ChatRecoveryTestAgent } from "./worker";

async function legacyAgent(
  lastClientTools: string | null,
  lastBody: string | null
) {
  const name = crypto.randomUUID();
  const agent = () =>
    getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      name
    );
  await (
    await agent()
  ).seedLegacyRequestContextForTest(lastClientTools, lastBody);
  await (await agent()).resetIsolateForTest().catch(() => {});
  return agent;
}

describe("AIChatAgent request context from an earlier release", () => {
  it("is read on a cold start and carried into the session value once; the rows stay for that release", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ theme: "dark" })
    );
    const state = await (await agent()).requestContextStateForTest();
    expect(state.clientTools).toEqual(["pick"]);
    expect(JSON.parse(state.body ?? "null")).toEqual({ theme: "dark" });
    expect(JSON.parse(state.stored ?? "null")).toEqual({
      clientTools: [{ name: "pick" }],
      body: { theme: "dark" }
    });
    // A rollback finds what it left: its own read returns its rows.
    expect(state.tableLeft).toBe(true);
    expect(await (await agent()).releaseRequestContextRowsForTest()).toEqual({
      lastClientTools: JSON.stringify([{ name: "pick" }]),
      lastBody: JSON.stringify({ theme: "dark" })
    });
  });

  it("does not carry the same rows again after this version cleared its own value", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ theme: "dark" })
    );
    expect(
      (await (await agent()).requestContextStateForTest()).stored
    ).not.toBeNull();
    await (await agent()).clearRequestContextForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    const after = await (await agent()).requestContextStateForTest();
    expect(after.stored).toBeNull();
    expect(after.clientTools).toBeNull();
  });

  it("carries what that release wrote after a rollback", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ theme: "dark" })
    );
    await (await agent()).requestContextStateForTest();
    // Rolled back: the release takes a request with another body.
    await (
      await agent()
    ).releaseWritesBodyForTest(JSON.stringify({ theme: "light" }));
    await (await agent()).resetIsolateForTest().catch(() => {});
    const state = await (await agent()).requestContextStateForTest();
    expect(JSON.parse(state.stored ?? "null")).toEqual({
      clientTools: [{ name: "pick" }],
      body: { theme: "light" }
    });
  });

  it("does not bring back two rows that together are over the row budget", async () => {
    const agent = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ big: "x".repeat(8_000_000) })
    );
    // One over the row budget is not kept, in storage or in memory: a
    // server turn reads the context when it starts, from storage.
    const carried = await (await agent()).requestContextStateForTest();
    expect(carried.clientTools).toBeNull();
    expect(carried.stored).toBeNull();
    expect(carried.tableLeft).toBe(true);
    await (await agent()).resetIsolateForTest().catch(() => {});
    const after = await (await agent()).requestContextStateForTest();
    expect(after.clientTools).toBeNull();
    expect(after.body).toBe("null");
  });

  it("leaves the empty table an earlier release created when there was nothing to carry", async () => {
    const agent = await legacyAgent(null, null);
    const state = await (await agent()).requestContextStateForTest();
    expect(state.stored).toBeNull();
    expect(state.tableLeft).toBe(true);
  });
});
