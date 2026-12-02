// Records runs of the real chat functions as JSON Lines for
// `everystate conform -trace <run>.jsonl ReplyEnd.tla` (design/models/ReplyEnd.tla).
// One line per step: the model's action and the modelled variables read
// from the real state (the offered / replayed / parked maps, the run's
// status, the recorded end, the end frames each socket got).
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Connection } from "agents";
import type { UIMessageChunk } from "ai";
import type { ChatTurnHostObject } from "../capabilities/chat-turn";
import { recentChatTerminal } from "../../chat/recent-terminals";
import {
  chatDispatch,
  replayTurn,
  resumeChat
} from "../../chat/chat-functions";
import {
  type ChatHooks,
  offeredIn,
  parkedIn,
  replayedIn
} from "../../chat/chat-host";

type Frame = Record<string, unknown>;
const R = "r1";

async function scenario(
  drive: (run: {
    step(action: string, params?: string[]): Promise<void>;
    chunk(): Promise<void>;
    finish(): Promise<void>;
    fail(): Promise<void>;
    resume(tab: "a" | "b"): Promise<void>;
    ack(tab: "a" | "b"): Promise<void>;
    stop(tab: "a" | "b"): Promise<void>;
    clear(tab: "a" | "b"): Promise<void>;
  }) => Promise<void>
): Promise<string> {
  const lines: string[] = [];
  const stub = env.ChatTurnHostObject.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (instance: ChatTurnHostObject) => {
    await instance.lifecycle.start();
    (instance.host as { hooks?: ChatHooks }).hooks = {
      ...instance.host.hooks,
      classifyError: () => "transient"
    };
    // The model's stream, one chunk at a time, at the driver's word.
    let controller!: ReadableStreamDefaultController<UIMessageChunk>;
    let attempts = 0;
    let deltas = 0;
    instance.host.respond = async () => {
      attempts++;
      return new ReadableStream<UIMessageChunk>({
        start(c) {
          controller = c;
        }
      });
    };
    const frames: Record<"a" | "b", Frame[]> = { a: [], b: [] };
    const tabs: Record<"a" | "b", Connection> = {
      a: {
        id: "a",
        readyState: 1,
        send: (t: string) => frames.a.push(JSON.parse(t))
      } as unknown as Connection,
      b: {
        id: "b",
        readyState: 1,
        send: (t: string) => frames.b.push(JSON.parse(t))
      } as unknown as Connection
    };
    instance.tabs.push(tabs.a, tabs.b);
    const toAck = new Set<string>();
    const endsOf = (tab: "a" | "b") =>
      frames[tab].filter(
        (f) =>
          f.type === "cf_agent_use_chat_response" &&
          f.id === R &&
          f.done === true
      ).length;
    const state = () => {
      const record = instance.tasks.peek(R);
      const phase =
        record?.status === "running"
          ? "streaming"
          : record?.status === "pending"
            ? record.waitReason === "retry"
              ? "retrying"
              : "queued"
            : "ended";
      const ended = recentChatTerminal(instance.kv, [R]);
      const term = !ended
        ? "none"
        : ended.error
          ? "error"
          : ended.outcome === "completed" || ended.outcome === undefined
            ? "done"
            : String(ended.outcome);
      const of = (map: Map<string, unknown>) =>
        [...map.keys()].filter((id) => id === "a" || id === "b").sort();
      return {
        phase,
        seq: deltas,
        term,
        offered: of(offeredIn(instance.streams)),
        replayed: of(replayedIn(instance.streams)),
        parked: of(parkedIn(instance.streams, "s1")),
        toAck: [...toAck].sort(),
        ends: { a: endsOf("a"), b: endsOf("b") }
      };
    };
    const step = async (action: string, params: string[] = []) => {
      lines.push(
        JSON.stringify({
          action,
          ...(params.length && { params }),
          state: state()
        })
      );
    };
    // The request, from tab a: the initial state.
    await chatDispatch(
      instance.deps,
      instance.lane,
      tabs.a,
      JSON.stringify({
        type: "cf_agent_use_chat_request",
        id: R,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              { id: "u1", role: "user", parts: [{ type: "text", text: "one" }] }
            ]
          })
        }
      })
    );
    // The turn has started (Start is not logged: the first line is taken after it).
    await vi.waitFor(() => expect(attempts).toBe(1));
    lines.push(
      JSON.stringify({
        action: "Start",
        state: { ...state(), phase: "streaming" }
      })
    );
    const noteOffers = (tab: "a" | "b", before: number) => {
      if (
        frames[tab]
          .slice(before)
          .some((f) => f.type === "cf_agent_stream_resuming")
      ) {
        toAck.add(tab);
      }
    };
    await drive({
      step,
      async chunk() {
        const before = { a: frames.a.length, b: frames.b.length };
        const wanted = deltas + 1;
        if (deltas === 0 || controller.desiredSize === null) {
          controller.enqueue({ type: "start", messageId: "a1" });
          controller.enqueue({ type: "text-start", id: `t${attempts}` });
        }
        controller.enqueue({
          type: "text-delta",
          id: `t${attempts}`,
          delta: `chunk${wanted} `
        });
        await vi.waitFor(async () =>
          expect(
            (await instance.streams.status(`chat-turn:${R}`))?.cursor ?? 0
          ).toBeGreaterThan(0)
        );
        // Let the turn send it.
        await vi.waitFor(() => {
          const sent = [...frames.a, ...frames.b].some((f) =>
            String(f.body ?? "").includes(`chunk${wanted} `)
          );
          const held = offeredIn(instance.streams).size === 2;
          expect(sent || held).toBe(true);
        });
        deltas = wanted;
        noteOffers("a", before.a);
        noteOffers("b", before.b);
        await step("Chunk");
      },
      async finish() {
        controller.enqueue({ type: "text-end", id: `t${attempts}` });
        controller.enqueue({ type: "finish" });
        controller.close();
        await instance.resultFor(R);
        // The run has settled: its status is read after its handler returned.
        await vi.waitFor(() =>
          expect(instance.tasks.peek(R)?.status).not.toBe("running")
        );
        await step("EndOk");
      },
      async fail() {
        controller.enqueue({ type: "error", errorText: "overloaded" });
        controller.close();
        await vi.waitFor(() =>
          expect(instance.tasks.peek(R)).toMatchObject({
            status: "pending",
            waitReason: "retry"
          })
        );
        await step("RetryFail");
      },
      async resume(tab) {
        const before = frames[tab].length;
        await resumeChat(instance.deps, instance.lane, tabs[tab]);
        noteOffers(tab, before);
        await step("Resume", [tab]);
      },
      async ack(tab) {
        toAck.delete(tab);
        await replayTurn(instance.deps, tabs[tab], R, instance.lane);
        await step("Ack", [tab]);
      },
      async stop(tab) {
        await chatDispatch(
          instance.deps,
          instance.lane,
          tabs[tab],
          JSON.stringify({ type: "cf_agent_chat_request_cancel", id: R })
        );
        await step("Stop", [tab]);
      },
      async clear(tab) {
        await chatDispatch(
          instance.deps,
          instance.lane,
          tabs[tab],
          JSON.stringify({ type: "cf_agent_chat_clear" })
        );
        await step("ClearStart");
      }
    });
  });
  return lines.join("\n");
}

describe("ReplyEnd: recorded runs", () => {
  it("prints them", async () => {
    const runs: Record<string, string> = {};
    // 1. A tab asks mid-stream, acknowledges, and both get the rest and one end.
    runs["join-mid-stream"] = await scenario(async (run) => {
      await run.chunk();
      await run.resume("b");
      await run.ack("b");
      await run.chunk();
      await run.finish();
    });
    // 2. Offered, and the turn ends before the acknowledgement (#3600's case).
    runs["end-before-ack"] = await scenario(async (run) => {
      await run.chunk();
      await run.resume("b");
      await run.chunk();
      await run.finish();
      await run.ack("b");
    });
    // 3. A clear while the request waits out its retry (#3611's case).
    runs["clear-during-retry"] = await scenario(async (run) => {
      await run.chunk();
      await run.fail();
      await run.clear("b");
    });
    // 4. The open finding: a stop during the retry, then the late acknowledgement.
    runs["stop-during-retry-late-ack"] = await scenario(async (run) => {
      await run.chunk();
      await run.resume("b");
      await run.fail();
      await run.stop("a");
      await run.ack("b");
    });
    expect(JSON.stringify(runs)).toBe("show");
  });
});
