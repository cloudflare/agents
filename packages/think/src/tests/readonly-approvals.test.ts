/**
 * A readonly connection (`shouldConnectionBeReadonly`) can see what waits
 * for a human, but cannot approve or reject it: `approveExecution` and
 * `rejectExecution` throw "Connection is readonly", as `setState()` does,
 * and the call stays pending for a writable connection or the server.
 */
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "../think";

type Role = "viewer" | "member";

async function connect(path: string, role: Role): Promise<WebSocket> {
  const res = await exports.default.fetch(
    `http://example.com/agents/${path}?role=${role}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  return ws;
}

type RpcReply = { success: boolean; result?: unknown; error?: string };

/** Call a client-callable method over the socket; resolves with the reply. */
function rpc(
  ws: WebSocket,
  method: string,
  args: unknown[]
): Promise<RpcReply> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(
      () => reject(new Error(`Timeout waiting for rpc ${method}`)),
      15_000
    );
    const handler = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (frame.type !== "rpc" || frame.id !== id || frame.done === false) {
        return;
      }
      clearTimeout(timer);
      ws.removeEventListener("message", handler);
      resolve({
        success: frame.success === true,
        result: frame.result,
        ...(typeof frame.error === "string" && { error: frame.error })
      });
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify({ type: "rpc", id, method, args }));
  });
}

function closeAll(...sockets: WebSocket[]) {
  for (const ws of sockets) ws.close();
}

type ActionsStub = {
  say(text: string): Promise<void>;
  seedReleasedPauseForTest(amount: number): Promise<string>;
  charged(): Promise<number>;
  pendingApprovals(executionId?: string): Promise<PendingApproval[]>;
  approveExecution(executionId: string): Promise<unknown>;
  rejectExecution(executionId: string, reason?: string): Promise<unknown>;
};

/**
 * An actions agent with one call waiting: `prompt` makes the model call an
 * action, `released` seeds a durable-pause decision a released Think parked.
 */
async function actionWaiting(
  setup: { prompt: string } | { released: true }
): Promise<{ think: ActionsStub; path: string; executionId: string }> {
  const name = crypto.randomUUID();
  const think = (await getAgentByName(
    env.ThinkHarnessActionsAgent,
    name
  )) as unknown as ActionsStub;
  let executionId: string;
  if ("prompt" in setup) {
    await think.say(setup.prompt);
    const [pending] = await think.pendingApprovals();
    executionId = pending.executionId;
  } else {
    executionId = await think.seedReleasedPauseForTest(5);
  }
  return {
    think,
    path: `think-harness-actions-agent/${name}`,
    executionId
  };
}

const actionCases = [
  ["an action with approval: true", { prompt: "charge 5" }],
  ["a durable-pause action", { prompt: "pause and charge 5" }],
  ["a parked durable-pause action", { released: true }]
] as const;

type ExecuteStub = {
  executeParts(): Promise<Array<{ state: string; output: unknown }>>;
  gatedCallCount(): Promise<number>;
  pendingExecutions(executionId?: string): Promise<unknown[]>;
  approveExecution(executionId: string): Promise<unknown>;
};

/** A member's chat turn whose `execute` call pauses for approval. */
async function executionWaiting(): Promise<{
  agent: ExecuteStub;
  path: string;
  member: WebSocket;
  executionId: string;
}> {
  const room = crypto.randomUUID();
  const path = `think-execute-hitl-agent/${room}`;
  const agent = (await getAgentByName(
    env.ThinkExecuteHitlAgent,
    room
  )) as unknown as ExecuteStub;
  const member = await connect(path, "member");
  const done = new Promise<void>((resolve) => {
    member.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (frame.type === "cf_agent_use_chat_response" && frame.done === true) {
        resolve();
      }
    });
  });
  const message: UIMessage = {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "deploy please" }]
  };
  member.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id: crypto.randomUUID(),
      init: { method: "POST", body: JSON.stringify({ messages: [message] }) }
    })
  );
  await done;
  const [part] = await agent.executeParts();
  const { executionId } = part.output as { executionId: string };
  expect(await agent.pendingExecutions(executionId)).toHaveLength(1);
  return { agent, path, member, executionId };
}

async function executeStatus(agent: ExecuteStub): Promise<string> {
  const [part] = await agent.executeParts();
  return (part.output as { status: string }).status;
}

describe("Think — a readonly connection and waiting calls", () => {
  for (const verb of ["approveExecution", "rejectExecution"] as const) {
    for (const [label, setup] of actionCases) {
      it(`cannot ${verb} ${label}`, async () => {
        const { think, path, executionId } = await actionWaiting(setup);
        const viewer = await connect(path, "viewer");

        const reply = await rpc(viewer, verb, [executionId]);
        expect(reply).toMatchObject({
          success: false,
          error: "Connection is readonly"
        });
        expect(await think.charged()).toBe(0);
        expect(await think.pendingApprovals(executionId)).toHaveLength(1);

        // A writable connection still decides it, and it runs once.
        const member = await connect(path, "member");
        expect(await rpc(member, "approveExecution", [executionId])).toEqual({
          success: true,
          result: { charged: 5 }
        });
        expect(await think.charged()).toBe(1);
        expect(await think.pendingApprovals()).toEqual([]);
        closeAll(viewer, member);
      });
    }

    it(`cannot ${verb} a paused execute call`, async () => {
      const { agent, path, member, executionId } = await executionWaiting();
      const viewer = await connect(path, "viewer");

      const reply = await rpc(viewer, verb, [executionId]);
      expect(reply).toMatchObject({
        success: false,
        error: "Connection is readonly"
      });
      expect(await agent.gatedCallCount()).toBe(0);
      expect(await executeStatus(agent)).toBe("paused");
      expect(await agent.pendingExecutions(executionId)).toHaveLength(1);

      // A writable connection still decides it, and it runs once.
      expect(
        await rpc(member, "approveExecution", [executionId])
      ).toMatchObject({ success: true, result: { status: "completed" } });
      await vi.waitFor(
        async () => expect(await executeStatus(agent)).toBe("completed"),
        { timeout: 8_000, interval: 50 }
      );
      expect(await agent.gatedCallCount()).toBe(1);
      closeAll(viewer, member);
    });
  }

  it("can still read pendingApprovals and pendingExecutions", async () => {
    const actions = await actionWaiting({ prompt: "charge 5" });
    const actionViewer = await connect(actions.path, "viewer");
    const approvals = await rpc(actionViewer, "pendingApprovals", []);
    expect(approvals.success).toBe(true);
    expect(approvals.result).toEqual([
      expect.objectContaining({ executionId: actions.executionId })
    ]);

    const execution = await executionWaiting();
    const executionViewer = await connect(execution.path, "viewer");
    const executions = await rpc(executionViewer, "pendingExecutions", []);
    expect(executions.success).toBe(true);
    expect(executions.result).toEqual([
      expect.objectContaining({ executionId: execution.executionId })
    ]);
    closeAll(actionViewer, executionViewer, execution.member);
  });
});

describe("Think — deciding waiting calls from a writable connection or the server", () => {
  it("a writable connection approves", async () => {
    const { think, path, executionId } = await actionWaiting({
      prompt: "charge 5"
    });
    const member = await connect(path, "member");
    expect(await rpc(member, "approveExecution", [executionId])).toEqual({
      success: true,
      result: { charged: 5 }
    });
    expect(await think.charged()).toBe(1);
    closeAll(member);
  });

  it("a writable connection rejects", async () => {
    const { think, path, executionId } = await actionWaiting({
      prompt: "pause and charge 5"
    });
    const member = await connect(path, "member");
    expect(
      await rpc(member, "rejectExecution", [executionId, "not now"])
    ).toMatchObject({
      success: true,
      result: { status: "rejected", executionId, reason: "not now" }
    });
    expect(await think.charged()).toBe(0);
    expect(await think.pendingApprovals()).toEqual([]);
    closeAll(member);
  });

  it("server code with no connection approves, while a viewer is connected", async () => {
    const { think, path, executionId } = await actionWaiting({
      prompt: "charge 5"
    });
    const viewer = await connect(path, "viewer");
    expect(await think.approveExecution(executionId)).toEqual({ charged: 5 });
    expect(await think.charged()).toBe(1);
    closeAll(viewer);
  });
});
