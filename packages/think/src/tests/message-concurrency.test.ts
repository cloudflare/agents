import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ChatResponseResult, MessageConcurrency } from "../think";

const CHAT_REQUEST = "cf_agent_use_chat_request";
const CHAT_RESPONSE = "cf_agent_use_chat_response";

type Frame = {
  type?: string;
  id?: string;
  done?: boolean;
  error?: boolean;
  outcome?: string;
};

type Agent = {
  setSlowStreamMode(
    enabled: boolean,
    delayMs?: number,
    chunkCount?: number
  ): Promise<void>;
  holdSlowStreamForTest(): Promise<void>;
  releaseSlowStreamForTest(): Promise<void>;
  setMessageConcurrency(concurrency: MessageConcurrency): Promise<void>;
  isChatTurnActiveForTest(): Promise<boolean>;
  receivedMessageCountForTest(type: string): Promise<number>;
  getSlowModelPromptTextsForTest(): Promise<
    Array<Array<{ role: string; text: string }>>
  >;
  getSlowModelCallTimesForTest(): Promise<number[]>;
  getMessages(): Promise<unknown[]>;
  getResponseLog(): Promise<ChatResponseResult[]>;
};

/** A tab on a fresh agent, with every frame it is sent. */
async function tab() {
  const room = crypto.randomUUID();
  const agent = (await getAgentByName(
    env.ThinkClientToolsAgent,
    room
  )) as unknown as Agent;
  const res = await exports.default.fetch(
    `http://example.com/agents/think-client-tools-agent/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const frames: Frame[] = [];
  const waiters = new Set<() => void>();
  ws.addEventListener("message", (event: MessageEvent) => {
    frames.push(JSON.parse(event.data as string) as Frame);
    for (const wake of waiters) wake();
  });
  onTestFinished(() => ws.close());
  /** Resolve once `ready()` holds, looked at again on every frame. */
  const until = (ready: () => boolean, what: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for ${what}`));
      }, 15_000);
      const check = () => {
        if (!ready()) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve();
      };
      waiters.add(check);
      check();
    });
  const ask = (text: string) => {
    const id = crypto.randomUUID();
    const message: UIMessage = {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text }]
    };
    ws.send(
      JSON.stringify({
        type: CHAT_REQUEST,
        id,
        init: { method: "POST", body: JSON.stringify({ messages: [message] }) }
      })
    );
    return id;
  };
  /** The final frame of request `id`, once it has one. */
  const end = async (id: string) => {
    const ended = () =>
      frames.find(
        (frame) =>
          frame.type === CHAT_RESPONSE && frame.id === id && frame.done === true
      );
    await until(() => ended() !== undefined, `the end of ${id}`);
    return ended() as Frame;
  };
  return { agent, frames, ask, end, until };
}

async function poll(ready: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 15_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const texts = (messages: unknown[]) =>
  (messages as UIMessage[]).map(
    (message) =>
      `${message.role}:${message.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")}`
  );

/**
 * A first question's reply is held while two more questions arrive, then
 * let go. Returns what the tab was told of each request, what is stored,
 * and what the model was sent, once every request has ended and no turn
 * runs.
 */
async function overlap(concurrency: MessageConcurrency) {
  const { agent, ask, end } = await tab();
  await agent.setSlowStreamMode(true, 20, 2);
  await agent.setMessageConcurrency(concurrency);
  // The first reply waits before its first chunk until released.
  await agent.holdSlowStreamForTest();
  onTestFinished(() => agent.releaseSlowStreamForTest());

  const first = ask("First");
  await poll(() => agent.isChatTurnActiveForTest(), "the first turn");
  const second = ask("Second");
  const third = ask("Third");
  const thirdSentAt = Date.now();
  await poll(
    async () => (await agent.receivedMessageCountForTest(CHAT_REQUEST)) >= 3,
    "the overlapping requests"
  );
  await agent.releaseSlowStreamForTest();

  const ends = {
    first: (await end(first)).outcome,
    second: (await end(second)).outcome,
    third: (await end(third)).outcome
  };
  await poll(
    async () => !(await agent.isChatTurnActiveForTest()),
    "the last turn to end"
  );
  const prompts = await agent.getSlowModelPromptTextsForTest();
  return {
    ends,
    stored: texts(await agent.getMessages()),
    // The user messages each model call was sent, oldest first.
    modelCalls: prompts.map((prompt) =>
      prompt
        .filter((message) => message.role === "user")
        .map((message) => message.text)
    ),
    callTimes: await agent.getSlowModelCallTimesForTest(),
    responses: (await agent.getResponseLog()).map((result) => result.status),
    thirdSentAt
  };
}

const REPLY = "assistant:chunk1 chunk2 ";

// docs/think/client-tools.md, 'Message Concurrency': each strategy's row
// of the table, and the paragraph under it on when a superseded message is
// stored. Every test here fails when the strategy is treated as "queue".
describe("messageConcurrency: questions that arrive while a reply streams", () => {
  // "Keep only the latest overlapping submit. Superseded submits still
  // persist their user messages but do not start their own model turn."
  it("latest: answers the newest, stores the superseded question and gives it no model turn", async () => {
    const run = await overlap("latest");

    // The superseded request is told it was skipped; the other two ran.
    expect(run.ends).toEqual({
      first: "completed",
      second: "skipped",
      third: "completed"
    });
    // Two model calls: the first question's, and one for the newest.
    expect(run.modelCalls).toHaveLength(2);
    expect(run.modelCalls[0]).toEqual(["First"]);
    expect(run.modelCalls[1].at(-1)).toBe("Third");
    expect(run.responses).toEqual(["completed", "completed"]);
    // "A superseded message … is stored when its turn would have started":
    // after the reply it waited behind, and it has no reply of its own.
    expect(run.stored).toEqual([
      "user:First",
      REPLY,
      "user:Second",
      "user:Third",
      REPLY
    ]);
  }, 40_000);

  // "Like "latest", but all overlapping user messages remain in the
  // conversation history. The model sees them all in one turn."
  it("merge: keeps each overlapping question as its own message and sends the model both in one turn", async () => {
    const run = await overlap("merge");

    // One model call after the first reply, and it holds both questions.
    expect(run.modelCalls).toHaveLength(2);
    expect(run.modelCalls[1]).toEqual(["First", "Second", "Third"]);
    expect(run.responses).toEqual(["completed", "completed"]);
    // Each question is its own stored message, answered once, together.
    expect(run.stored).toEqual([
      "user:First",
      REPLY,
      "user:Second",
      "user:Third",
      REPLY
    ]);
    expect(run.ends).toEqual({
      first: "completed",
      second: "skipped",
      third: "completed"
    });
  }, 40_000);

  // "Trailing-edge latest with a quiet window".
  it("debounce: runs one turn for the newest question, and not before the quiet window has passed", async () => {
    const debounceMs = 400;
    const run = await overlap({ strategy: "debounce", debounceMs });

    expect(run.ends).toEqual({
      first: "completed",
      second: "skipped",
      third: "completed"
    });
    expect(run.modelCalls).toHaveLength(2);
    expect(run.modelCalls[1].at(-1)).toBe("Third");
    // No model call inside the window: the second call starts at least the
    // window after the last question was sent (the agent got it later
    // still).
    expect(run.callTimes[1] - run.thirdSentAt).toBeGreaterThanOrEqual(
      debounceMs
    );
    expect(run.stored).toEqual([
      "user:First",
      REPLY,
      "user:Second",
      "user:Third",
      REPLY
    ]);
  }, 40_000);
});
