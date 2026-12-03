import { describe, expect, it } from "vitest";
import { cancelledAt } from "../cancelled-at";

/** A source that counts how many parts were asked of it. */
function counted() {
  let pulls = 0;
  let cancelled = false;
  const source = new ReadableStream<number>(
    {
      pull(controller) {
        pulls++;
        controller.enqueue(pulls);
      },
      cancel() {
        cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );
  return {
    source,
    pulls: () => pulls,
    cancelled: () => cancelled
  };
}

describe("cancelledAt", () => {
  it("reads nothing from its source before it is read", async () => {
    const { source, pulls } = counted();
    const stream = cancelledAt(source, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pulls()).toBe(0);
    const reader = stream.getReader();
    expect((await reader.read()).value).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // One part asked for, one part read: none ahead.
    expect(pulls()).toBe(1);
  });

  it("cancels its source at a stop that comes before anything was read", async () => {
    const { source, pulls, cancelled } = counted();
    const stop = new AbortController();
    const stream = cancelledAt(source, stop.signal);
    stop.abort();
    expect((await stream.getReader().read()).done).toBe(true);
    expect(cancelled()).toBe(true);
    expect(pulls()).toBe(0);
  });

  it("cancels its source and ends when the signal aborts", async () => {
    const { source, cancelled } = counted();
    const stop = new AbortController();
    const reader = cancelledAt(source, stop.signal).getReader();
    await reader.read();
    stop.abort();
    expect((await reader.read()).done).toBe(true);
    expect(cancelled()).toBe(true);
  });
});
