import { afterEach, expect, it, vi } from "vitest";
import { DeepgramSTT } from "../src/index";

class MockWebSocket extends EventTarget {
  accept = vi.fn();
  send = vi.fn();
  close = vi.fn(() => this.dispatchEvent(new Event("close")));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("rejects readiness and reports a fatal error when the socket upgrade fails", async () => {
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ webSocket: undefined }) as unknown as Response)
  );
  const fatalErrors: unknown[] = [];

  try {
    const session = new DeepgramSTT({ apiKey: "test-key" }).createSession({
      onFatalError: (error) => fatalErrors.push(error)
    });
    if (!session.waitUntilReady) throw new Error("expected readiness method");

    await expect(session.waitUntilReady()).rejects.toThrow(
      "Deepgram did not return a WebSocket"
    );
    expect(fatalErrors).toHaveLength(1);
    expect((fatalErrors[0] as Error).message).toBe(
      "Deepgram did not return a WebSocket"
    );
  } finally {
    errorLog.mockRestore();
  }
});

it("reports one runtime fatal error and ignores intentional close", async () => {
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  const ws = new MockWebSocket();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ webSocket: ws }) as unknown as Response)
  );
  const fatalErrors: unknown[] = [];

  try {
    const session = new DeepgramSTT({ apiKey: "test-key" }).createSession({
      onFatalError: (error) => fatalErrors.push(error)
    });
    await session.waitUntilReady?.();

    ws.dispatchEvent(new Event("error"));
    ws.dispatchEvent(new Event("close"));
    session.close();

    expect(fatalErrors).toHaveLength(1);
    expect((fatalErrors[0] as Error).message).toBe("Deepgram WebSocket error");
  } finally {
    errorLog.mockRestore();
  }
});

it("opens the Deepgram socket through fetch with an https URL", async () => {
  const ws = new MockWebSocket();
  const fetchMock = vi.fn(
    async () => ({ webSocket: ws }) as unknown as Response
  );
  vi.stubGlobal("fetch", fetchMock);

  const session = new DeepgramSTT({ apiKey: "test-key" }).createSession();
  await session.waitUntilReady?.();
  session.close();

  const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  expect(url.protocol).toBe("https:");
  expect(url.host).toBe("api.deepgram.com");
});

it("flushes finalized segments on UtteranceEnd when speech_final never arrives", async () => {
  const ws = new MockWebSocket();
  const fetchMock = vi.fn(
    async () => ({ webSocket: ws }) as unknown as Response
  );
  vi.stubGlobal("fetch", fetchMock);
  const utterances: string[] = [];

  const session = new DeepgramSTT({ apiKey: "test-key" }).createSession({
    onUtterance: (text) => utterances.push(text)
  });
  await session.waitUntilReady?.();

  const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  expect(url.searchParams.get("utterance_end_ms")).toBe("1000");

  const send = (data: unknown) =>
    ws.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  const result = (transcript: string) => ({
    type: "Results",
    is_final: true,
    speech_final: false,
    channel: { alternatives: [{ transcript }] }
  });

  send(result("hello there"));
  send(result("how are you"));
  expect(utterances).toEqual([]);

  send({ type: "UtteranceEnd", last_word_end: -1 });
  expect(utterances).toEqual([]);

  send({ type: "UtteranceEnd", last_word_end: 2.5 });
  expect(utterances).toEqual(["hello there how are you"]);

  send({ type: "UtteranceEnd", last_word_end: 3 });
  expect(utterances).toHaveLength(1);
  session.close();
});

it("defaults utterance_end_ms to no less than endpointingMs", async () => {
  const urlFor = async (options: { endpointingMs?: number }) => {
    const fetchMock = vi.fn(
      async () => ({ webSocket: new MockWebSocket() }) as unknown as Response
    );
    vi.stubGlobal("fetch", fetchMock);
    const session = new DeepgramSTT({
      apiKey: "test-key",
      ...options
    }).createSession();
    await session.waitUntilReady?.();
    session.close();
    return new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  };

  expect((await urlFor({})).searchParams.get("utterance_end_ms")).toBe("1000");
  expect(
    (await urlFor({ endpointingMs: 2500 })).searchParams.get("utterance_end_ms")
  ).toBe("2500");
  expect(
    (await urlFor({ endpointingMs: 6000 })).searchParams.has("utterance_end_ms")
  ).toBe(false);
});

it("emits once when speech_final is followed by UtteranceEnd", async () => {
  const ws = new MockWebSocket();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ webSocket: ws }) as unknown as Response)
  );
  const utterances: string[] = [];

  const session = new DeepgramSTT({ apiKey: "test-key" }).createSession({
    onUtterance: (text) => utterances.push(text)
  });
  await session.waitUntilReady?.();

  const send = (data: unknown) =>
    ws.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  const result = (transcript: string, speechFinal: boolean) => ({
    type: "Results",
    is_final: true,
    speech_final: speechFinal,
    channel: { alternatives: [{ transcript }] }
  });

  send(result("book a flight", false));
  send(result("to Boston", true));
  send({ type: "UtteranceEnd", last_word_end: 2.5 });
  expect(utterances).toEqual(["book a flight to Boston"]);
  session.close();
});
