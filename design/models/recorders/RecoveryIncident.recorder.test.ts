// Records runs of the real chat turn as JSON Lines for
// `everystate conform -hidden 2 -trace <run>.jsonl RecoveryIncident.tla`
// (design/models/RecoveryIncident.tla). Copy to packages/agents/src/tests/chat-host/.
// One line per logged step: the model's action and the modelled variables
// read from the real state (the run's status, the recovery events published,
// the results the turn reported).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { UIMessageChunk } from "ai";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import { backdateTaskWake } from "../capabilities/tasks";
import { chatDispatch } from "../../chat/chat-functions";
import type { ChatHooks } from "../../chat/chat-host";
import type { Connection } from "agents";

const tab = {
  id: "tab-1",
  readyState: 1,
  send: () => {}
} as unknown as Connection;

function observe(instance: ChatTurnHostObject, requestId: string) {
  const record = instance.tasks.peek(requestId);
  const run =
    record?.status === "running"
      ? "running"
      : record?.status === "pending"
        ? record.waitReason === "retry"
          ? "backoff"
          : "dead"
        : "ended";
  return {
    run,
    events: instance.events
      .map((event) => event.type)
      .filter((type) => type.startsWith("chat:recovery:"))
      .map((type) => type.slice("chat:recovery:".length)),
    reports: instance.results.filter((r) => r.requestId === requestId).length
  };
}

/** A reply that streams some text, then fails with an error the turn tries again after. */
async function cutIntoBackoff(instance: ChatTurnHostObject, hooks?: ChatHooks) {
  await instance.lifecycle.start();
  instance.reply = [
    { type: "start", messageId: "a1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Part" },
    { type: "error", errorText: "overloaded" }
  ];
  (instance.host as { hooks?: ChatHooks }).hooks = {
    ...instance.host.hooks,
    classifyError: () => "transient",
    ...hooks
  };
  await instance.sessions.session("s1").appendMessage({
    id: "u1",
    role: "user",
    parts: [{ type: "text", text: "Hi" }]
  } as never);
  const { runId } = await instance.tasks.run(
    instance.lane.definition,
    { trigger: "submit-message", questionId: "u1" } as never,
    { lane: instance.lane.lane, start: "now", retain: false }
  );
  return runId;
}

describe("RecoveryIncident: recorded runs", () => {
  it("prints them", async () => {
    const runs: Record<string, string> = {};

    // 1. A failure the turn tries again after; the next attempt finishes the reply.
    {
      const lines: string[] = [];
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      let id = "";
      await runInDurableObject(
        stub,
        async (instance: ChatTurnHostObject, state) => {
          id = await cutIntoBackoff(instance);
          lines.push(
            JSON.stringify({ action: "LiveFail", state: observe(instance, id) })
          );
          instance.host.respond = async () =>
            new ReadableStream<UIMessageChunk>({
              start(controller) {
                controller.enqueue({ type: "text-start", id: "t2" });
                controller.enqueue({
                  type: "text-delta",
                  id: "t2",
                  delta: " more"
                });
                controller.enqueue({ type: "text-end", id: "t2" });
                controller.enqueue({ type: "finish" });
                controller.close();
              }
            });
          backdateTaskWake(state.storage, id);
          await state.storage.setAlarm(Date.now());
        }
      );
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await vi.waitFor(() => expect(observe(instance, id).run).toBe("ended"));
        lines.push(
          JSON.stringify({ action: "Complete", state: observe(instance, id) })
        );
      });
      runs["fail-then-recover"] = lines.join("\n");
    }

    // 2. A stop while the request waits out its retry.
    {
      const lines: string[] = [];
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        const id = await cutIntoBackoff(instance);
        lines.push(
          JSON.stringify({ action: "LiveFail", state: observe(instance, id) })
        );
        await chatDispatch(
          instance.deps,
          instance.lane,
          tab,
          JSON.stringify({ type: "cf_agent_chat_request_cancel", id })
        );
        lines.push(
          JSON.stringify({
            action: "Cancel",
            params: ["stop"],
            state: observe(instance, id)
          })
        );
      });
      runs["stop-in-backoff"] = lines.join("\n");
    }

    // 3. The app's hook declines to recover.
    {
      const lines: string[] = [];
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      let id = "";
      await runInDurableObject(
        stub,
        async (instance: ChatTurnHostObject, state) => {
          id = await cutIntoBackoff(instance, {
            onRecovery: () => ({ continue: false })
          });
          lines.push(
            JSON.stringify({ action: "LiveFail", state: observe(instance, id) })
          );
          backdateTaskWake(state.storage, id);
          await state.storage.setAlarm(Date.now());
        }
      );
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await vi.waitFor(() => expect(observe(instance, id).run).toBe("ended"));
        lines.push(
          JSON.stringify({
            action: "Recover",
            params: { decision: "decline" },
            state: observe(instance, id)
          })
        );
      });
      runs["hook-declines"] = lines.join("\n");
    }

    // 4. The app's hook throws.
    {
      const lines: string[] = [];
      const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
      let id = "";
      await runInDurableObject(
        stub,
        async (instance: ChatTurnHostObject, state) => {
          id = await cutIntoBackoff(instance, {
            onRecovery: () => {
              throw new Error("hook failed");
            }
          });
          lines.push(
            JSON.stringify({ action: "LiveFail", state: observe(instance, id) })
          );
          backdateTaskWake(state.storage, id);
          await state.storage.setAlarm(Date.now());
        }
      );
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
        await vi.waitFor(() => expect(observe(instance, id).run).toBe("ended"));
        lines.push(
          JSON.stringify({
            action: "Recover",
            params: { decision: "throw" },
            state: observe(instance, id)
          })
        );
      });
      runs["hook-throws"] = lines.join("\n");
    }
    expect(JSON.stringify(runs)).toBe("show");
  });
});
