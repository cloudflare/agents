import { afterEach, describe, expect, it, vi } from "vitest";
import { takeDeliveryReport } from "../../dynamic-agents/unlisted-sockets";
import { ChatFrames, EndedRequests } from "../chat-frames";
import { CHAT_MESSAGE_TYPES } from "../protocol";

describe("EndedRequests", () => {
  afterEach(() => vi.useRealTimers());

  it("counts a sub-agent socket the root accepted before a broadcast it was not left out of as told (F5c)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const ended = new EndedRequests();
    // A facet's start broadcasts the end before it knows its sockets.
    ended.broadcast("req-1", ["resuming-tab"]);

    // The socket the root accepted before: it got the frame.
    expect(ended.has({ id: "tab", acceptedAt: 9_000 }, "req-1")).toBe(true);
    // A same-id socket accepted after the broadcast: it did not.
    expect(ended.has({ id: "tab", acceptedAt: 11_000 }, "req-1")).toBe(false);
    // Accepted in the broadcast's millisecond: maybe after it, so not told.
    expect(ended.has({ id: "tab", acceptedAt: 10_000 }, "req-1")).toBe(false);
    // A socket the broadcast left out.
    expect(ended.has({ id: "resuming-tab", acceptedAt: 9_000 }, "req-1")).toBe(
      false
    );
    // A root socket (no acceptedAt) is known by its object only.
    expect(ended.has({ id: "root-tab" }, "req-1")).toBe(false);
    // Another request.
    expect(ended.has({ id: "tab", acceptedAt: 9_000 }, "req-2")).toBe(false);
  });

  it("still knows a socket it noted by object", () => {
    const ended = new EndedRequests();
    const socket = { id: "tab" };
    ended.note(socket, "req-1");
    expect(ended.has(socket, "req-1")).toBe(true);
    expect(ended.has({ id: "tab" }, "req-1")).toBe(false);
  });

  it("records a broadcast as reaching unlisted sockets only when the host says it does", () => {
    for (const [reachesUnlisted, listedTab, told] of [
      [true, false, true],
      [false, false, false],
      // A listed socket gets it, so the root's fan-out also reaches its
      // unlisted ones.
      [false, true, true]
    ] as const) {
      const kv = new Map<string, unknown>();
      const frames = new ChatFrames({
        broadcast: () => {},
        connections: () => (listedTab ? [{ id: "listed" }] : []),
        reachesUnlisted: () => reachesUnlisted,
        kv: {
          get: (key: string) => kv.get(key),
          put: (key: string, value: unknown) => void kv.set(key, value),
          delete: (key: string) => kv.delete(key)
        },
        resuming: new Set<string>(),
        storedOriginIds: () => undefined,
        recoveryOriginIds: () => undefined,
        clientView: (messages: unknown) => ({ messages })
      } as unknown as ConstructorParameters<typeof ChatFrames>[0]);
      frames.broadcast({
        type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
        id: "req-1",
        body: "",
        done: true
      } as Parameters<ChatFrames["broadcast"]>[0]);
      // A facet that lists its sockets and skipped a broadcast with no
      // listed recipient told an unlisted socket nothing.
      expect(frames.ended.has({ id: "tab", acceptedAt: 0 }, "req-1")).toBe(
        told
      );
    }
  });

  it("does not record a broadcast whose only listed socket was told already", () => {
    const kv = new Map<string, unknown>();
    const listed = { id: "listed" };
    const frames = new ChatFrames({
      broadcast: () => {},
      connections: () => [listed],
      reachesUnlisted: () => false,
      kv: {
        get: (key: string) => kv.get(key),
        put: (key: string, value: unknown) => void kv.set(key, value),
        delete: (key: string) => kv.delete(key)
      },
      resuming: new Set<string>(),
      storedOriginIds: () => undefined,
      recoveryOriginIds: () => undefined,
      clientView: (messages: unknown) => ({ messages })
    } as unknown as ConstructorParameters<typeof ChatFrames>[0]);
    frames.ended.note(listed, "req-1");
    frames.broadcast({
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: "req-1",
      body: "",
      done: true
    } as Parameters<ChatFrames["broadcast"]>[0]);
    // Every listed socket is left out, so a sub-agent skips the fan-out:
    // an unlisted socket got nothing.
    expect(frames.ended.has({ id: "tab", acceptedAt: 0 }, "req-1")).toBe(false);
  });

  it("dates a broadcast by when the root sent it, after a connect it was queued behind (F5c)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const kv = new Map<string, unknown>();
    let report: ((sentAt: number) => void) | undefined;
    const frames = new ChatFrames({
      // A starting sub-agent's broadcast: it takes the report before it
      // awaits the root, which sends it later.
      broadcast: () => {
        report = takeDeliveryReport();
      },
      connections: () => [],
      reachesUnlisted: () => true,
      kv: {
        get: (key: string) => kv.get(key),
        put: (key: string, value: unknown) => void kv.set(key, value),
        delete: (key: string) => kv.delete(key)
      },
      resuming: new Set<string>(),
      storedOriginIds: () => undefined,
      recoveryOriginIds: () => undefined,
      clientView: (messages: unknown) => ({ messages })
    } as unknown as ConstructorParameters<typeof ChatFrames>[0]);
    frames.broadcast({
      type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
      id: "req-1",
      body: "",
      done: true
    } as Parameters<ChatFrames["broadcast"]>[0]);
    const tab = { id: "tab", acceptedAt: 10_500 };
    // Accepted after the hand-over, before the root sent it.
    expect(frames.ended.has(tab, "req-1")).toBe(false);
    report?.(11_000);
    expect(frames.ended.has(tab, "req-1")).toBe(true);
    // A socket accepted after the root sent it got nothing.
    expect(frames.ended.has({ id: "late", acceptedAt: 11_500 }, "req-1")).toBe(
      false
    );
    // Only the broadcast that took it gets the report.
    expect(takeDeliveryReport()).toBeUndefined();
  });

  it("does not count a socket the sub-agent took in while the end's broadcast waited (T-switch-taken-in)", () => {
    // A sub-agent's queued broadcast leaves out every socket it takes in
    // while the broadcast waits, and reports the time the broadcast was
    // MADE, not the later time the root sent it: a socket taken in between
    // the two got nothing, and its resume must be told the end.
    vi.useFakeTimers();
    // An end broadcast made at 10,000 whose delivery is reported as `at`.
    const endReportedAt = (at: number) => {
      vi.setSystemTime(10_000);
      const kv = new Map<string, unknown>();
      let report: ((sentAt: number) => void) | undefined;
      const frames = new ChatFrames({
        broadcast: () => {
          report = takeDeliveryReport();
        },
        connections: () => [],
        reachesUnlisted: () => true,
        kv: {
          get: (key: string) => kv.get(key),
          put: (key: string, value: unknown) => void kv.set(key, value),
          delete: (key: string) => kv.delete(key)
        },
        resuming: new Set<string>(),
        storedOriginIds: () => undefined,
        recoveryOriginIds: () => undefined,
        clientView: (messages: unknown) => ({ messages })
      } as unknown as ConstructorParameters<typeof ChatFrames>[0]);
      frames.broadcast({
        type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
        id: "req-1",
        body: "",
        done: true
      } as Parameters<ChatFrames["broadcast"]>[0]);
      // The broadcast took the report: its delivery time comes from it.
      expect(report).toBeDefined();
      report?.(at);
      return frames;
    };
    // Taken in at 10,500, while the broadcast waited; the root sent it at
    // 11,000.
    const takenInMeanwhile = { id: "late", acceptedAt: 10_500 };
    // Reported with the root's send time, the socket would count as told,
    // though it was left out: its resume would get no end.
    expect(endReportedAt(11_000).ended.has(takenInMeanwhile, "req-1")).toBe(
      true
    );
    // Reported with the time it was made, as the sub-agent does: not told.
    const frames = endReportedAt(10_000);
    expect(frames.ended.has(takenInMeanwhile, "req-1")).toBe(false);
    // A socket that was a recipient before the broadcast was made got it.
    expect(frames.ended.has({ id: "early", acceptedAt: 9_000 }, "req-1")).toBe(
      true
    );
  });
});
