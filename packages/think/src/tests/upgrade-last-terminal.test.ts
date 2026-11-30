import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

/**
 * Upgrade test for a released row (H11): the end of the last failed turn,
 * which think@0.24.0 kept under `cf:chat:last-terminal` for a tab that was
 * away. After a real restart a tab that comes back is still told it.
 * Public behaviour only, so it runs on Think and on the harness-backed
 * Think alike.
 */
describe("Think upgraded over the last failed turn's end a release kept", () => {
  it("tells a tab that comes back how that turn ended", async () => {
    const name = `last-terminal-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkProgrammaticTestAgent.get(
        env.ThinkProgrammaticTestAgent.idFromName(name)
      );
    // Start it once, then leave the release's record and end the isolate.
    await (
      await getAgentByName(env.ThinkProgrammaticTestAgent, name)
    ).isTasksIdleForTest();
    await runInDurableObject(stub(), async (_instance, state) => {
      await state.storage.put("cf:chat:last-terminal", {
        requestId: "req-before-upgrade",
        body: "it failed before the upgrade"
      });
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);

    const res = await exports.default.fetch(
      `http://example.com/agents/think-programmatic-test-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const end = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("the tab was not told the turn's end")),
        8000
      );
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(event.data as string) as Record<
          string,
          unknown
        >;
        if (frame.type === "cf_agent_stream_resuming") {
          ws.send(
            JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
          );
        }
        if (
          frame.type === "cf_agent_use_chat_response" &&
          frame.done === true
        ) {
          clearTimeout(timer);
          resolve(frame);
        }
      });
    });
    ws.send(JSON.stringify({ type: "cf_agent_stream_resume_request" }));
    expect(await end).toMatchObject({
      id: "req-before-upgrade",
      body: "it failed before the upgrade",
      error: true,
      done: true
    });
    ws.close();
  });
});
