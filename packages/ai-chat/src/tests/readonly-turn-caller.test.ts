import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import { MessageType } from "../types";
import { connectChatWS } from "./test-utils";

// A chat turn runs for the socket that sent its request, not another that
// uses the same `_pk` (it is client-supplied), and a readonly connection's
// turn stays readonly after that connection closes.

type Member = { user: string; role: "viewer" | "admin"; pk: string };

const viewer: Member = { user: "bob", role: "viewer", pk: "bob-tab" };
const admin: Member = { user: "alice", role: "admin", pk: "alice-tab" };

function sendChatRequest(ws: WebSocket, requestId: string): void {
  ws.send(
    JSON.stringify({
      type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
      id: requestId,
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: `user-${requestId}`,
              role: "user",
              parts: [{ type: "text", text: "write the state" }]
            }
          ]
        })
      }
    })
  );
}

async function room() {
  const name = crypto.randomUUID();
  const agent = await getAgentByName(env.ReadonlyTurnAgent, name);
  const connect = async ({ user, role, pk }: Member) => {
    const query = new URLSearchParams({ _pk: pk, user, role });
    return (await connectChatWS(`/agents/readonly-turn-agent/${name}?${query}`))
      .ws;
  };
  // Sends a request from `ws`, waits until its turn is held, and lets the
  // turn go once `meanwhile` has run; resolves to what the turn saw.
  const turn = async (ws: WebSocket, meanwhile?: () => Promise<void>) => {
    const requestId = crypto.randomUUID();
    sendChatRequest(ws, requestId);
    await expect.poll(() => agent.turnReachedForTest(requestId)).toBe(true);
    await meanwhile?.();
    await agent.releaseTurnForTest(requestId);
    await expect.poll(() => agent.seenForTest(requestId)).toBeDefined();
    return agent.seenForTest(requestId);
  };
  const closeAndWait = async (ws: WebSocket, left: number) => {
    ws.close(1000);
    await expect.poll(() => agent.connectionCountForTest()).toBe(left);
  };
  return { agent, connect, turn, closeAndWait };
}

describe("a chat turn's connection", () => {
  it("stays readonly once the readonly viewer that asked has closed", async () => {
    const { agent, connect, turn, closeAndWait } = await room();
    const ws = await connect(viewer);
    expect(await turn(ws, () => closeAndWait(ws, 0))).toEqual({
      caller: null,
      setState: "blocked: Connection is readonly"
    });
    expect((await agent.state).lastActor).toBeNull();
  });

  it.each([
    ["while both are open", false],
    ["after the viewer has closed", true]
  ])(
    "is never a writable socket that shares the viewer's _pk, %s",
    async (_when, viewerLeaves) => {
      const { agent, connect, turn, closeAndWait } = await room();
      const viewerWs = await connect({ ...viewer, pk: "shared-tab" });
      const adminWs = await connect({ ...admin, pk: "shared-tab" });
      expect(
        await turn(viewerWs, async () => {
          if (viewerLeaves) await closeAndWait(viewerWs, 1);
        })
      ).toEqual({
        caller: viewerLeaves ? null : "bob:viewer",
        setState: "blocked: Connection is readonly"
      });
      expect((await agent.state).lastActor).toBeNull();
      viewerWs.close(1000);
      adminWs.close(1000);
    }
  );

  it("can still write state once a writable member that asked has closed", async () => {
    const { connect, turn, closeAndWait } = await room();
    const ws = await connect(admin);
    expect(await turn(ws, () => closeAndWait(ws, 0))).toEqual({
      caller: null,
      setState: "ok"
    });
  });
});
