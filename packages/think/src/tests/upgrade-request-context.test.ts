import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

/**
 * Upgrade test for a released row (H11): the last request's client tools
 * and body, which think@0.24.0 kept in `think_config` (`lastClientTools`,
 * `lastBody`). After a real restart a turn the server starts still runs
 * with them, and the two keys are gone: moved once, not kept. Public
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
        expect(
          ((await (await agent()).getMessages()) as unknown as unknown[]).length
        ).toBe(0)
      );
      ws.close();
    };
    return {
      agent,
      stub,
      releaseWrites,
      releaseReads,
      restart,
      serverTurn,
      seed,
      clearFromTab
    };
  }

  it("runs a server turn with the tab's client tools and body, and the release's two keys are gone", async () => {
    const { releaseReads, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "dark" });
    expect(turn.tools).toContain("pick");
    // Moved, not copied: nothing of the release is left to read again.
    expect(await releaseReads("lastClientTools")).toBeUndefined();
    expect(await releaseReads("lastBody")).toBeUndefined();
  });

  it("moves them once: a later start runs with the same context and finds no key", async () => {
    const { releaseReads, restart, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    await serverTurn();
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toEqual({ theme: "dark" });
    expect(turn.tools).toContain("pick");
    expect(await releaseReads("lastClientTools")).toBeUndefined();
    expect(await releaseReads("lastBody")).toBeUndefined();
  });

  it("does not write the release's values over a request context this version stored since", async () => {
    const { releaseReads, releaseWrites, restart, serverTurn, seed } = chat();
    await seed({ theme: "dark" });
    expect((await serverTurn()).body).toEqual({ theme: "dark" });
    // Keys an earlier start could not move are still there, older than
    // what this version holds now.
    await releaseWrites("lastBody", JSON.stringify({ theme: "light" }));
    await restart();
    expect((await serverTurn()).body).toEqual({ theme: "dark" });
    expect(await releaseReads("lastBody")).toBeUndefined();
  });

  it("a tab's clear drops the moved context with the chat: a later start brings nothing back", async () => {
    const { releaseReads, restart, serverTurn, seed, clearFromTab } = chat();
    await seed({ theme: "dark" });
    await serverTurn();
    await clearFromTab();
    expect(await releaseReads("lastClientTools")).toBeUndefined();
    expect(await releaseReads("lastBody")).toBeUndefined();
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toBeNull();
    expect(turn.tools).not.toContain("pick");
  });

  it("touches nothing on an object the release never ran on: the same two keys there are not read as a request context", async () => {
    const { agent, stub, releaseReads, restart, serverTurn } = chat();
    await (await agent()).setTextOnlyMode(true);
    // The same rows, with no mark of the release on the object.
    await runInDurableObject(stub(), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO think_config (key, value) VALUES ('lastBody', ?)",
        JSON.stringify({ theme: "dark" })
      );
    });
    await restart();
    const turn = await serverTurn();
    expect(turn.body).toBeNull();
    expect(JSON.parse((await releaseReads("lastBody")) ?? "null")).toEqual({
      theme: "dark"
    });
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
