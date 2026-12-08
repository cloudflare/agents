import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";

const MSG_MESSAGES = "cf_agent_chat_messages";

type Frame = { type: string; connect?: boolean; messages?: UIMessage[] };

/**
 * A tab, with the transcripts it is sent after its connect transcript.
 * Resolves once the connect transcript has arrived, so no wait is guessed.
 */
async function connectTab(room: string) {
  const res = await exports.default.fetch(
    `http://example.com/agents/think-client-tools-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  const seen: string[][] = [];
  const waiters: Array<() => void> = [];
  let connected!: () => void;
  const onConnect = new Promise<void>((resolve) => (connected = resolve));
  ws.addEventListener("message", (e: MessageEvent) => {
    const frame = JSON.parse(e.data as string) as Frame;
    if (frame.type !== MSG_MESSAGES) return;
    if (frame.connect) return connected();
    seen.push(frame.messages!.map((m) => m.id));
    for (const wake of waiters.splice(0)) wake();
  });
  ws.accept();
  await onConnect;
  /** Wait until a transcript holding `id` has been sent. */
  const transcriptWith = async (id: string) => {
    while (!seen.some((ids) => ids.includes(id))) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  return { ws, seen, transcriptWith };
}

function message(id: string): UIMessage {
  return { id, role: "system", parts: [{ type: "text", text: id }] };
}

describe("Think addMessages broadcast option", () => {
  it("sends no transcript when broadcast is false", async () => {
    const room = `add-quiet-${crypto.randomUUID()}`;
    const { ws, seen, transcriptWith } = await connectTab(room);
    const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
    await agent.addMessages([message("quiet")], { broadcast: false });
    // A broadcast write after it: its transcript is the barrier, and the
    // only one the tab is sent.
    await agent.addMessages([message("loud")]);
    await transcriptWith("loud");
    expect(seen).toEqual([["quiet", "loud"]]);
    ws.close();
  });

  it("sends the transcript by default", async () => {
    const room = `add-loud-${crypto.randomUUID()}`;
    const { ws, seen, transcriptWith } = await connectTab(room);
    const agent = await getAgentByName(env.ThinkClientToolsAgent, room);
    await agent.addMessages([message("loud")]);
    await transcriptWith("loud");
    expect(seen.at(-1)).toContain("loud");
    ws.close();
  });
});
