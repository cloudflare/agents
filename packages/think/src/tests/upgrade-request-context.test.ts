import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

/**
 * Upgrade test for a released row (H11): the last request's client tools
 * and body, which think@0.24.0 kept in `think_config` (`lastClientTools`,
 * `lastBody`). After a real restart a turn the server starts still runs
 * with them, and the old keys are gone. Public behaviour only, so it runs
 * on Think and on the harness-backed Think alike.
 */
describe("Think upgraded over the request context a release kept", () => {
  it("runs a server turn with the tab's client tools and body, and deletes the old keys", async () => {
    const name = `request-context-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkClientToolsAgent.get(env.ThinkClientToolsAgent.idFromName(name));
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkClientToolsAgent, name);
    // Start it once, so the release's table is there to write into.
    await (await agent()).setTextOnlyMode(true);
    await runInDurableObject(stub(), (_instance, state) => {
      const put = (key: string, value: string) =>
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO think_config (key, value) VALUES (?, ?)",
          key,
          value
        );
      put(
        "lastClientTools",
        JSON.stringify([{ name: "pick", description: "Pick one" }])
      );
      put("lastBody", JSON.stringify({ theme: "dark" }));
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);

    await (await agent()).setTextOnlyMode(true);
    await (await agent()).saveMessagesForTest("a turn the server starts");
    const bodies: unknown[] = await (await agent()).getTurnBodiesForTest();
    expect(bodies.at(-1)).toEqual({ theme: "dark" });
    expect(await (await agent()).getLastTurnToolNames()).toContain("pick");
    const left = await runInDurableObject(stub(), (_instance, state) =>
      state.storage.sql
        .exec(
          "SELECT key FROM think_config WHERE key IN ('lastClientTools', 'lastBody')"
        )
        .toArray()
    );
    expect(left).toEqual([]);
  });
});
