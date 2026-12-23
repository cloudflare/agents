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

  it("shows each part to its observer as it is read, and reads none ahead for it", async () => {
    const { source, pulls } = counted();
    const shown: number[] = [];
    const stream = cancelledAt(source, new AbortController().signal, (part) =>
      shown.push(part)
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing is asked of the source, or shown, before the first read.
    expect(pulls()).toBe(0);
    expect(shown).toEqual([]);
    const reader = stream.getReader();
    for (let read = 1; read <= 3; read++) {
      expect((await reader.read()).value).toBe(read);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // As many parts asked for as were read, and each shown once.
      expect(pulls()).toBe(read);
      expect(shown).toHaveLength(read);
    }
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
