import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { ThinkFiberTestAgent } from "./agents/fiber";

async function freshAgent(name: string) {
  return getAgentByName(
    env.ThinkFiberTestAgent as unknown as DurableObjectNamespace<ThinkFiberTestAgent>,
    name
  );
}

describe("Think — runFiber", () => {
  it("should run a fiber to completion and return the result", async () => {
    const agent = await freshAgent("rf-basic");
    const result = await agent.runSimpleFiber("hello");
    expect(result).toBe("hello");

    const log = await agent.getExecutionLog();
    expect(log).toContain("executed:hello");
  });

  it("should clean up the fiber row on completion", async () => {
    const agent = await freshAgent("rf-cleanup");
    await agent.runSimpleFiber("done");

    const count = (await agent.getRunningFiberCount()) as unknown as number;
    expect(count).toBe(0);
  });

  it("should support checkpointing via ctx.stash()", async () => {
    const agent = await freshAgent("rf-checkpoint");
    const result = await agent.runCheckpointFiber(["a", "b", "c"]);
    expect(result).toEqual(["a", "b", "c"]);

    const log = await agent.getExecutionLog();
    expect(log).toEqual(["step:a", "step:b", "step:c"]);
  });

  it("should propagate errors from fiber execution", async () => {
    const agent = await freshAgent("rf-error");
    const errorMsg = await agent.runFailingFiber();
    expect(errorMsg).toBe("Intentional fiber error");

    const count = (await agent.getRunningFiberCount()) as unknown as number;
    expect(count).toBe(0);
  });

  it("should support fire-and-forget fibers", async () => {
    const agent = await freshAgent("rf-fire-forget");
    await agent.fireAndForgetFiber("background");
    await agent.waitFor(200);

    const log = await agent.getExecutionLog();
    expect(log).toContain("bg:background");
  });
});

describe("Think — fiber recovery", () => {
  it("opens the start's spans under think_start, with the names think 0.24 gave them", async () => {
    const agent = await freshAgent("start-spans");
    const spans = (await agent.getSpansOpened()) as unknown as {
      name: string;
      under: string | undefined;
    }[];
    const think = spans.filter(
      (span) => span.name === "think_start" || span.under === "think_start"
    );
    expect(think.map((span) => span.name)).toEqual([
      "think_start",
      "initialize_think_session",
      "hydrate_think_session",
      "initialize_think_chat",
      // The Agent's own start (the app's `onStart` runs inside it).
      "agent_start",
      "recover_think_durable_work",
      "reconcile_think_schedules"
    ]);
  });

  it("accepts a submission inside chat_submission and accept_chat_submission", async () => {
    const agent = await freshAgent("submission-spans");
    await agent.submitMessages([
      {
        id: "q1",
        role: "user",
        parts: [{ type: "text", text: "hello" }]
      }
    ]);
    const spans = (await agent.getSpansOpened()) as unknown as {
      name: string;
      under: string | undefined;
    }[];
    expect(
      spans.filter((span) => span.name.endsWith("chat_submission"))
    ).toEqual([
      { name: "chat_submission", under: undefined },
      { name: "accept_chat_submission", under: "chat_submission" }
    ]);
  });

  it("accepts a tab's request inside chat_interaction, the chat dispatch's span, as this agent's", async () => {
    const room = `interaction-span-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    const response = await exports.default.fetch(
      `http://example.com/agents/think-fiber-test-agent/${room}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket as WebSocket;
    ws.accept();
    ws.send(
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: "req-interaction-span",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-interaction-span",
                role: "user",
                parts: [{ type: "text", text: "hello" }]
              }
            ]
          })
        }
      })
    );
    await expect
      .poll(async () =>
        ((await agent.getSpansOpened()) as unknown as { name: string }[]).map(
          (span) => span.name
        )
      )
      .toContain("chat_interaction");
    ws.close();
  });

  it("should detect and recover an interrupted fiber", async () => {
    const agent = await freshAgent("rf-recovery");
    await agent.insertInterruptedFiber("test-fiber", {
      progress: "halfway"
    });

    await agent.triggerRecovery();

    const recovered = (await agent.getRecoveredFibers()) as Array<
      Record<string, unknown>
    >;
    expect(recovered).toHaveLength(1);
    expect(recovered[0].name).toBe("test-fiber");
    expect(recovered[0].snapshot).toEqual({ progress: "halfway" });
  });

  it("should clean up the fiber row after recovery", async () => {
    const agent = await freshAgent("rf-recovery-cleanup");
    await agent.insertInterruptedFiber("cleanup-fiber");

    await agent.triggerRecovery();

    const count = (await agent.getRunningFiberCount()) as unknown as number;
    expect(count).toBe(0);
  });
});
