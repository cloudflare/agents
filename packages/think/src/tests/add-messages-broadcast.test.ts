import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";

const MSG_MESSAGES = "cf_agent_chat_messages";

async function connectWS(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-client-tools-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  return ws;
}

function message(id: string): UIMessage {
  return { id, role: "system", parts: [{ type: "text", text: id }] };
}

function transcripts(ws: WebSocket): string[][] {
  const seen: string[][] = [];
  ws.addEventListener("message", (e: MessageEvent) => {
    const msg = JSON.parse(e.data as string) as {
      type: string;
      messages?: UIMessage[];
    };
    if (msg.type === MSG_MESSAGES) seen.push(msg.messages!.map((m) => m.id));
  });
  return seen;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

describe("Think addMessages broadcast option", () => {
  it("sends no transcript when broadcast is false", async () => {
    const room = `add-quiet-${crypto.randomUUID()}`;
    const ws = await connectWS(room);
    await settle();
    const seen = transcripts(ws);
    const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
    await agent.addMessages([message("quiet")], { broadcast: false });
    await settle();
    expect(seen).toEqual([]);
    const stored = (await agent.getMessages()) as UIMessage[];
    expect(stored.map((m) => m.id)).toContain("quiet");
    ws.close();
  });

  it("sends the transcript by default", async () => {
    const room = `add-loud-${crypto.randomUUID()}`;
    const ws = await connectWS(room);
    await settle();
    const seen = transcripts(ws);
    const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
    await agent.addMessages([message("loud")]);
    await settle();
    expect(seen.at(-1)).toContain("loud");
    ws.close();
  });
});
