/**
 * What an approval card shows for a paused `execute` call: Think's default
 * description from the first pending call, or what the agent's
 * `describePausedExecution` sets, through a real turn on both Thinks.
 */
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

const MSG_CHAT_REQUEST = "cf_agent_use_chat_request";
const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";

type DescribeStub = {
  describeAsForTest(mode: "default" | "permissions"): Promise<void>;
  pendingApprovals(): Promise<
    Array<{
      executionId: string;
      source?: string;
      descriptor: Record<string, unknown>;
    }>
  >;
};

/** Park one execute call (`tools.deploy({ target: "prod" })`) from a turn. */
async function parkedDescriptor(mode: "default" | "permissions") {
  const room = crypto.randomUUID();
  const agent = (await getAgentByName(
    env.ThinkExecuteDescribeAgent,
    room
  )) as unknown as DescribeStub;
  await agent.describeAsForTest(mode);
  const res = await exports.default.fetch(
    `http://example.com/agents/think-execute-describe-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const done = new Promise<void>((resolve) => {
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        done?: boolean;
      };
      if (frame.type === MSG_CHAT_RESPONSE && frame.done) resolve();
    });
  });
  ws.send(
    JSON.stringify({
      type: MSG_CHAT_REQUEST,
      id: crypto.randomUUID(),
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [
            {
              id: crypto.randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "deploy" }]
            }
          ]
        })
      }
    })
  );
  await done;
  ws.close();
  const approvals = await agent.pendingApprovals();
  expect(approvals).toHaveLength(1);
  return approvals[0];
}

describe("Think: what an approval card shows for a paused execute call", () => {
  it("names it after the first pending call when the agent describes nothing", async () => {
    const approval = await parkedDescriptor("default");
    expect(approval.source).toBe("codemode");
    expect(approval.descriptor).toMatchObject({
      action: "tools.deploy",
      summary: "tools.deploy",
      input: { target: "prod" },
      kind: "durable-pause",
      toolCallId: expect.stringMatching(/.+/)
    });
  });

  it("shows the permissions the agent's describePausedExecution sets", async () => {
    const approval = await parkedDescriptor("permissions");
    expect(approval.descriptor).toMatchObject({
      action: "tools.deploy",
      summary: "Deploy to prod",
      permissions: ["deploy:prod"],
      risk: "high",
      kind: "durable-pause",
      // The card's identity stays the call's own.
      toolCallId: expect.stringMatching(/.+/)
    });
  });
});
