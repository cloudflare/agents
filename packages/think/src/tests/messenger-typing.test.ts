// The messenger typing indicator (#2324), on a fake clock.
//
// In a file of its own: `vi.useFakeTimers()` replaces the timers of the
// whole isolate, and the Durable Objects other messenger tests start share
// that isolate. A timer such an object armed (a lock's wait, a retry) then
// fired when these tests advanced the fake clock, from this test's context,
// and the object's I/O failed there ("Cannot perform I/O on behalf of a
// different Durable Object"). No Durable Object runs in this file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deliverMessengerReply,
  ERROR_MESSENGER_RESPONSE,
  TextStreamCallback,
  type MessengerEvent
} from "../messengers";

const baseEvent: MessengerEvent = {
  capabilities: { canStream: true },
  kind: "mention",
  message: {
    attachments: [
      {
        mediaType: "text/plain",
        name: "notes.txt",
        size: 12,
        url: "https://example.com/notes.txt"
      }
    ],
    author: {
      fullName: "Ada Lovelace",
      userId: "telegram:user",
      userName: "ada"
    },
    id: "message-1",
    isMention: true,
    providerMessageId: "message-1",
    text: "summarize this"
  },
  messengerId: "telegram",
  provider: "telegram",
  thread: {
    id: "telegram:-100123:42",
    isDirectMessage: false,
    providerThreadId: "telegram:-100123:42",
    title: "General"
  }
};

describe("typing indicator (#2324)", () => {
  // A fake clock: the refresh interval, the model's delay and the checks
  // after the turn all move only when the test advances time.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  /** Run the delivery to its end on the fake clock. */
  async function settle<T>(delivered: Promise<T>): Promise<T> {
    let done = false;
    void delivered.then(
      () => (done = true),
      () => (done = true)
    );
    for (let i = 0; i < 1000 && !done; i++) {
      await vi.advanceTimersByTimeAsync(5);
    }
    if (!done) throw new Error("the delivery never ended on the fake clock");
    return delivered;
  }

  function deliver(
    startTyping: () => Promise<void>,
    chat: (callback: TextStreamCallback) => Promise<void> = async (
      callback
    ) => {
      await sleep(60);
      callback.onEvent(JSON.stringify({ type: "text-delta", delta: "hi" }));
    },
    log: string[] = []
  ) {
    const posts: string[] = [];
    const delivered = deliverMessengerReply({
      event: baseEvent,
      policy: { typingRefreshMs: 10 },
      surface: {
        async post(message) {
          log.push("post");
          if (isAsyncIterable(message)) {
            posts.push(...(await collectText(message)));
            return;
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        },
        startTyping
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat: (_message, callback) =>
          chat(callback as unknown as TextStreamCallback)
      }
    });
    return { delivered, posts };
  }

  it("still runs the turn when the typing indicator fails", async () => {
    const { delivered, posts } = deliver(() =>
      Promise.reject(new Error("typing unavailable"))
    );
    await settle(delivered);

    expect(posts).toEqual(["hi"]);
  });

  it("refreshes until the first text, then stops", async () => {
    let typing = 0;
    const { delivered } = deliver(() => {
      typing++;
      return Promise.resolve();
    });
    await settle(delivered);
    const afterTurn = typing;
    await vi.advanceTimersByTimeAsync(50);

    expect(afterTurn).toBeGreaterThan(1);
    expect(typing).toBe(afterTurn);
  });

  it("stops refreshing when the turn fails", async () => {
    let typing = 0;
    const { delivered, posts } = deliver(
      () => {
        typing++;
        return Promise.resolve();
      },
      async () => {
        await sleep(30);
        throw new Error("model failed");
      }
    );
    await settle(delivered);
    const afterTurn = typing;
    await vi.advanceTimersByTimeAsync(50);

    expect(typing).toBe(afterTurn);
    expect(posts).toEqual([ERROR_MESSENGER_RESPONSE]);
  });

  it("never overlaps slow typing requests or lets one land after the first post", async () => {
    const log: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const { delivered, posts } = deliver(
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        log.push("typing:start");
        await sleep(25);
        log.push("typing:end");
        inFlight--;
      },
      undefined,
      log
    );
    await settle(delivered);
    await vi.advanceTimersByTimeAsync(50);

    expect(posts).toEqual(["hi"]);
    expect(maxInFlight).toBe(1);
    const firstPost = log.indexOf("post");
    expect(firstPost).toBeGreaterThan(0);
    expect(log.slice(firstPost).filter((e) => e !== "post")).toEqual([]);
  });

  it.each(["first", "refresh"] as const)(
    "still posts the reply when the %s typing request never settles",
    async (stalled) => {
      let calls = 0;
      // The test owns the requests it stalls: each is settled when it
      // ends, so nothing it started is left pending for a later test.
      const stalledRequests: Array<() => void> = [];
      const { delivered, posts } = deliver(() => {
        calls++;
        return stalled === "first" || calls > 1
          ? new Promise<void>((resolve) => stalledRequests.push(resolve))
          : Promise.resolve();
      });
      try {
        await settle(delivered);

        expect(posts).toEqual(["hi"]);
        // The request this case stalls was made, and is the only one:
        // requests never overlap.
        expect(stalledRequests).toHaveLength(1);
      } finally {
        for (const release of stalledRequests) release();
        await vi.advanceTimersByTimeAsync(0);
      }
    }
  );
});

async function collectText(stream: AsyncIterable<string>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<string> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}
