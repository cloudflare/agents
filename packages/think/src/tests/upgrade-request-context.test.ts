import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

/**
 * Upgrade test for a released row (H11): the last request's client tools
 * and body, which think@0.24.0 kept in `think_config` (`lastClientTools`,
 * `lastBody`). After a real restart a turn the server starts still runs
 * with them. The keys stay, for that release after a rollback. Public
 * behaviour only.
 */
describe("Think upgraded over the request context a release kept", () => {
  function chat() {
    const name = `request-context-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkClientToolsAgent.get(env.ThinkClientToolsAgent.idFromName(name));
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkClientToolsAgent, name);
    /** think@0.24.0's own write of a config key (`_configSet`). */
    const releaseWrites = (key: string, value: string) =>
      runInDurableObject(stub(), (_instance, state) => {
        // As think 0.24 leaves an object it started on: its schema mark.
        state.storage.kv.put("cf_agents:schema_version", 14);
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO think_config (key, value) VALUES (?, ?)",
          key,
          value
        );
      });
    /** think@0.24.0's own read of a config key (`_configGet`). */
    const releaseReads = (key: string) =>
      runInDurableObject(
        stub(),
        (_instance, state) =>
          state.storage.sql
            .exec<{
              value: string;
            }>("SELECT value FROM think_config WHERE key = ?", key)
            .toArray()[0]?.value
      );
    const restart = () =>
      runInDurableObject(stub(), (_instance, state) => {
        try {
          state.abort("upgrade");
        } catch {
          // The abort ends this isolate; the next request starts a new one.
        }
      }).catch(() => undefined);
    const serverTurn = async () => {
      await (await agent()).setTextOnlyMode(true);
      await (await agent()).saveMessagesForTest("a turn the server starts");
      const bodies: unknown[] = await (await agent()).getTurnBodiesForTest();
      return {
        body: bodies.at(-1),
        tools: await (await agent()).getLastTurnToolNames()
      };
    };
    const seed = async (body: unknown) => {
      // Start it once, so the release's table is there to write into.
      await (await agent()).setTextOnlyMode(true);
      await releaseWrites(
        "lastClientTools",
        JSON.stringify([{ name: "pick", description: "Pick one" }])
      );
      await releaseWrites("lastBody", JSON.stringify(body));
      await restart();
    };
    /** A tab clears the chat, as the Clear button does. */
    const clearFromTab = async () => {
      const res = await exports.default.fetch(
        `http://example.com/agents/think-client-tools-agent/${name}`,
        { headers: { Upgrade: "websocket" } }
      );
      const ws = res.webSocket as WebSocket;
      ws.accept();
      ws.send(JSON.stringify({ type: "cf_agent_chat_clear" }));
      await vi.waitFor(async () =>
        expect(await releaseReads("lastBody")).toBeUndefined()
      );
      ws.close();
    };
    return {
      agent,
      releaseWrites,
      releaseReads,
      restart,
      serverTurn,
      seed,
      clearFromTab
    };
  }

  it("runs a server turn with the tab's client tools and body, and leaves the release's keys for a rollback", async () => {
    const { releaseReads, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "dark" });
    expect(turn.tools).toContain("pick");
    // What 0.24.0 reads after a rollback: what it left (a continuation
    // pending there still runs with its client tools).
    expect(
      JSON.parse((await releaseReads("lastClientTools")) ?? "null")
    ).toEqual([{ name: "pick", description: "Pick one" }]);
    expect(JSON.parse((await releaseReads("lastBody")) ?? "null")).toEqual({
      theme: "dark"
    });
  });

  it("leaves the release's keys over a clear and a second start", async () => {
    const { agent, releaseReads, restart, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    await serverTurn();
    await (await agent()).clearMessages();
    await restart();
    await serverTurn();
    // think 0.24 kept them over a clear: a rollback finds them.
    expect(JSON.parse((await releaseReads("lastBody")) ?? "null")).toEqual({
      theme: "dark"
    });
    expect(
      JSON.parse((await releaseReads("lastClientTools")) ?? "null")
    ).toEqual([{ name: "pick", description: "Pick one" }]);
  });

  it("carries what that release wrote after a rollback, over the value carried before", async () => {
    const { releaseWrites, restart, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    expect((await serverTurn()).body).toEqual({ theme: "dark" });
    // Rolled back: the release takes a request with another body.
    await releaseWrites("lastBody", JSON.stringify({ theme: "light" }));
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "light" });
    expect(turn.tools).toContain("pick");
    // And not again at the start after that.
    await restart();
    expect((await serverTurn()).body).toEqual({ theme: "light" });
  });

  it("removes the release's keys when a tab clears the chat, as 0.24's clear from a tab did: a rollback does not bring them back", async () => {
    const { releaseReads, restart, serverTurn, seed, clearFromTab } = chat();
    await seed({ theme: "dark" });
    await serverTurn();
    await clearFromTab();
    // What 0.24.0 reads after a rollback: nothing.
    expect(await releaseReads("lastClientTools")).toBeUndefined();
    expect(await releaseReads("lastBody")).toBeUndefined();
    // And a later start here has nothing to carry.
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toBeNull();
    expect(turn.tools).not.toContain("pick");
  });

  it("carries the same values again when the release writes them after a tab cleared the chat", async () => {
    const { serverTurn, seed, clearFromTab } = chat();
    await seed({ theme: "dark" });
    await serverTurn();
    await clearFromTab();
    // A rollback: 0.24.0 takes a request with the body and tools it had
    // before. Then this version starts again.
    await seed({ theme: "dark" });
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "dark" });
    expect(turn.tools).toContain("pick");
  });

  it("carries them at the first start on an object only that release ran on", async () => {
    const name = `request-context-first-${crypto.randomUUID()}`;
    const stub = env.ThinkClientToolsAgent.get(
      env.ThinkClientToolsAgent.idFromName(name)
    );
    // What think 0.24.0 leaves: its schema mark, its config table and the
    // two keys. This version has not started on the object.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put("cf_agents:schema_version", 14);
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS think_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );
      for (const [key, value] of [
        ["lastClientTools", JSON.stringify([{ name: "pick" }])],
        ["lastBody", JSON.stringify({ theme: "dark" })]
      ]) {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO think_config (key, value) VALUES (?, ?)",
          key,
          value
        );
      }
    });
    const agent = await getAgentByName(env.ThinkClientToolsAgent, name);
    await agent.setTextOnlyMode(true);
    await agent.saveMessagesForTest("a turn the server starts");
    const bodies: unknown[] = await agent.getTurnBodiesForTest();
    expect(bodies.at(-1)).toEqual({ theme: "dark" });
    expect(await agent.getLastTurnToolNames()).toContain("pick");
  });

  it("keeps the chat's request context over a clear, as think 0.24 did: a server turn afterwards has the tab's body and tools", async () => {
    const { agent, restart, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    expect((await serverTurn()).body).toEqual({ theme: "dark" });
    await (await agent()).clearMessages();
    // In the isolate that cleared, and in the one after it.
    expect((await serverTurn()).body).toEqual({ theme: "dark" });
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "dark" });
    expect(turn.tools).toContain("pick");
  });
});
