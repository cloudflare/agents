import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import { describe, expect, it, onTestFinished, vi } from "vitest";

/**
 * What admitted a turn (`trigger`), as `beforeTurn`, `activeTurn` and the
 * turn's events report it: docs/think/lifecycle-hooks.md, "`trigger` …
 * What admitted the turn: "ws-chat", "rpc", "submission", and so on".
 */

/** The `chat:turn:start` triggers of `room`, in order. */
function turnStarts(room: string): string[] {
  const triggers: string[] = [];
  onTestFinished(
    subscribe("chat", (event) => {
      if (event.type === "chat:turn:start" && event.name === room) {
        triggers.push(event.payload.trigger);
      }
    })
  );
  return triggers;
}

async function tab(agent: string, room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/${agent}/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket;
  if (!ws) throw new Error("no socket");
  const frames: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  ws.accept();
  return {
    ws,
    frames,
    send: (frame: object) => ws.send(JSON.stringify(frame))
  };
}

const request = (id: string, text: string, extra: object = {}) => ({
  type: "cf_agent_use_chat_request",
  id,
  init: {
    method: "POST",
    body: JSON.stringify({
      messages: [
        { id: `u-${id}`, role: "user", parts: [{ type: "text", text }] }
      ],
      ...extra
    })
  }
});

describe("Think: what admitted the turn", () => {
  it("is ws-chat for a tab's request and auto-continuation for the turn its tool answer starts", async () => {
    const room = crypto.randomUUID();
    const triggers = turnStarts(room);
    await getAgentByName(env.ThinkClientToolsAgent, room);
    const client = await tab("think-client-tools-agent", room);
    try {
      client.send(
        request("req-1", "do the thing", {
          clientTools: [{ name: "client_action", description: "A client tool" }]
        })
      );
      const call = await vi.waitFor(
        () => {
          const found = client.frames
            .map((frame) =>
              typeof frame.body === "string" && frame.body.length > 0
                ? (JSON.parse(frame.body) as {
                    type?: string;
                    toolCallId?: string;
                  })
                : {}
            )
            .find((chunk) => chunk.type === "tool-input-available");
          expect(found).toBeDefined();
          return found!;
        },
        { timeout: 8000, interval: 20 }
      );
      await vi.waitFor(
        () =>
          expect(
            client.frames.some((frame) => frame.id === "req-1" && frame.done)
          ).toBe(true),
        { timeout: 8000, interval: 20 }
      );
      client.send({
        type: "cf_agent_tool_result",
        toolCallId: call.toolCallId,
        toolName: "client_action",
        output: "done",
        autoContinue: true
      });
      await vi.waitFor(
        () => expect(triggers).toEqual(["ws-chat", "auto-continuation"]),
        { timeout: 8000, interval: 20 }
      );
    } finally {
      client.ws.close();
    }
  }, 30_000);

  it("is a recovery's for the turn that runs again after a reset", async () => {
    const room = crypto.randomUUID();
    const triggers = turnStarts(room);
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(["one ", "two ", "three ", "four ", "five "], 150);
    const client = await tab("think-test-agent", room);
    client.send(request("req-reset", "count"));
    await vi.waitFor(
      () =>
        expect(
          client.frames.some(
            (frame) =>
              typeof frame.body === "string" &&
              frame.body.includes('"text-delta"')
          )
        ).toBe(true),
      { timeout: 8000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    client.ws.close();
    await vi.waitFor(
      async () => {
        await agent();
        expect(triggers).toEqual(["ws-chat", "recovery-continue"]);
      },
      { timeout: 15_000, interval: 50 }
    );
  }, 30_000);

  it("continueLastTurn runs under the trigger its caller names", async () => {
    const room = crypto.randomUUID();
    const triggers = turnStarts(room);
    const agent = (await getAgentByName(
      env.ThinkTestAgent,
      room
    )) as unknown as {
      testChat(message: string): Promise<unknown>;
      continueAsForTest(trigger: string): Promise<string>;
      getTurnIdentityLogForTest(): Promise<
        Array<{ trigger: string | null; activeTrigger: string | null }>
      >;
    };
    await agent.testChat("Hello");
    expect(await agent.continueAsForTest("scheduled")).toBe("completed");
    expect(triggers).toEqual(["rpc", "scheduled"]);
    // `beforeTurn` and `activeTurn` say the same.
    expect((await agent.getTurnIdentityLogForTest()).at(-1)).toMatchObject({
      trigger: "scheduled",
      activeTrigger: "scheduled"
    });
  });

  it("onChatRecovery is told the interrupted request's body and client tools", async () => {
    const room = crypto.randomUUID();
    const agent = () => getAgentByName(env.ThinkTestAgent, room);
    await (
      await agent()
    ).useSlowModelForTest(["one ", "two ", "three ", "four ", "five "], 150);
    const client = await tab("think-test-agent", room);
    client.send(
      request("req-body", "count", {
        theme: "dark",
        clientTools: [{ name: "pick", description: "Pick one" }]
      })
    );
    await vi.waitFor(
      () =>
        expect(
          client.frames.some(
            (frame) =>
              typeof frame.body === "string" &&
              frame.body.includes('"text-delta"')
          )
        ).toBe(true),
      { timeout: 8000, interval: 20 }
    );
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    client.ws.close();
    await vi.waitFor(
      async () =>
        expect(
          await (
            (await agent()) as unknown as {
              recoveryRequestForTest(): Promise<unknown>;
            }
          ).recoveryRequestForTest()
        ).toEqual({ lastBody: { theme: "dark" }, lastClientTools: ["pick"] }),
      { timeout: 15_000, interval: 50 }
    );
  }, 30_000);
});
