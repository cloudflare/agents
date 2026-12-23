import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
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
  return { agent, name };
}

/** A tab clears the chat, as the Clear button does. */
async function clearFromTab(name: string): Promise<void> {
  const res = await exports.default.fetch(
    `http://example.com/agents/chat-recovery-test-agent/${name}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket as WebSocket;
  ws.accept();
  ws.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
  ws.close();
}

describe("AIChatAgent request context from an earlier release", () => {
  it("is moved into the session value at the first start, and that release's table is gone", async () => {
    const { agent } = await legacyAgent(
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
    expect(state.tableLeft).toBe(false);
  });

  it("is not brought back at a later start once this version cleared its own value", async () => {
    const { agent } = await legacyAgent(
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

  it("is gone after a tab clears the chat, at a later start too", async () => {
    const { agent, name } = await legacyAgent(
      JSON.stringify([{ name: "pick" }]),
      JSON.stringify({ theme: "dark" })
    );
    await (await agent()).requestContextStateForTest();
    await clearFromTab(name);
    await vi.waitFor(async () =>
      expect(
        (await (await agent()).requestContextStateForTest()).stored
      ).toBeNull()
    );
    await (await agent()).resetIsolateForTest().catch(() => {});
    const after = await (await agent()).requestContextStateForTest();
    expect(after.stored).toBeNull();
    expect(after.clientTools).toBeNull();
  });

  it("keeps that release's rows and table when the two together are over what one value holds", async () => {
    const tools = JSON.stringify([{ name: "pick" }]);
    const body = JSON.stringify({ big: "x".repeat(8_000_000) });
    const { agent } = await legacyAgent(tools, body);
    // Not stored here, and not thrown away: the rows stay where they are.
    const carried = await (await agent()).requestContextStateForTest();
    expect(carried.clientTools).toBeNull();
    expect(carried.stored).toBeNull();
    expect(carried.tableLeft).toBe(true);
    expect(await (await agent()).releaseRequestContextRowsForTest()).toEqual({
      lastClientTools: tools,
      lastBody: body
    });
    await (await agent()).resetIsolateForTest().catch(() => {});
    const after = await (await agent()).requestContextStateForTest();
    expect(after.stored).toBeNull();
    expect(after.tableLeft).toBe(true);
  });

  it("removes the empty table an earlier release created when there was nothing to move", async () => {
    const { agent } = await legacyAgent(null, null);
    const state = await (await agent()).requestContextStateForTest();
    expect(state.stored).toBeNull();
    expect(state.tableLeft).toBe(false);
  });

  it("with nothing to move, a sub-agent's migration writes nothing, and a root drops the four empty tables", async () => {
    const steps = async (facet: boolean) =>
      (
        await getAgentByName(
          env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
          crypto.randomUUID()
        )
      ).emptyMigrationWritesForTest(facet);
    // No statement that writes: not an empty DELETE, not a CREATE.
    expect(await steps(true)).toEqual([]);
    expect((await steps(false)).sort()).toEqual([
      "DROP TABLE cf_agents_chat_progress",
      "DROP TABLE cf_ai_chat_agent_tool_milestones",
      "DROP TABLE cf_ai_chat_agent_tool_runs",
      "DROP TABLE cf_ai_chat_request_context"
    ]);
  });
});
