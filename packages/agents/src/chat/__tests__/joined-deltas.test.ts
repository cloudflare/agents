import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, it } from "vitest";
import { joinedDeltas } from "../joined-deltas";

async function built(chunks: readonly UIMessageChunk[]): Promise<UIMessage> {
  let last: UIMessage | undefined;
  for await (const snapshot of readUIMessageStream({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      }
    })
  })) {
    last = snapshot;
  }
  if (!last) throw new Error("no message");
  return last;
}

const text = (id: string, delta: string, extra: object = {}) =>
  ({ type: "text-delta", id, delta, ...extra }) as UIMessageChunk;
const reasoning = (id: string, delta: string) =>
  ({ type: "reasoning-delta", id, delta }) as UIMessageChunk;

describe("joinedDeltas", () => {
  it("joins a run of one part's deltas into one, and builds the same message", async () => {
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      text("t1", "one "),
      text("t1", "two "),
      text("t1", "three"),
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.map((chunk) => chunk.type)).toEqual([
      "start",
      "text-start",
      "text-delta",
      "text-end",
      "finish"
    ]);
    expect(joined[2]).toEqual(text("t1", "one two three"));
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("joins across a delta that carries provider metadata, keeping it when later deltas omit it", async () => {
    const marked = text("t1", "three ", { providerMetadata: { p: { m: 1 } } });
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      text("t1", "one "),
      text("t1", "two "),
      marked,
      text("t1", "four "),
      text("t1", "five"),
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.filter((chunk) => chunk.type === "text-delta")).toEqual([
      text("t1", "one two three four five", {
        providerMetadata: { p: { m: 1 } }
      })
    ]);
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("joins a run whose deltas carry varying per-delta provider metadata, keeping the last non-nullish value", async () => {
    // As a provider that attaches per-chunk metadata to each delta sends them.
    const meta = { providerMetadata: { openai: { itemId: "rs_1" } } };
    const other = { providerMetadata: { openai: { itemId: "rs_2" } } };
    const marked = (delta: string, extra: object) =>
      ({
        type: "reasoning-delta",
        id: "r1",
        delta,
        ...extra
      }) as UIMessageChunk;
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "reasoning-start", id: "r1" },
      marked("a", meta),
      marked("b", meta),
      marked("c", meta),
      marked("d", other),
      marked("e", { providerMetadata: undefined }),
      { type: "reasoning-end", id: "r1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.filter((chunk) => chunk.type === "reasoning-delta")).toEqual([
      marked("abcde", other)
    ]);
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("preserves provider metadata from part start when no delta in the run sets it", async () => {
    const chunks = [
      { type: "start", messageId: "a1" },
      {
        type: "text-start",
        id: "t1",
        providerMetadata: { p: { fromStart: true } }
      },
      text("t1", "one "),
      text("t1", "two", { providerMetadata: undefined }),
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    const delta = joined.find((chunk) => chunk.type === "text-delta");
    expect(delta).toEqual(text("t1", "one two"));
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("keeps the fields of a run's last delta, as the reader does for deltas read one by one", async () => {
    // Equal as JSON, not the same object: a later delta leaves a key out
    // that an earlier one carried as undefined.
    const earlier = { providerMetadata: { p: { a: 1, b: undefined } } };
    const later = { providerMetadata: { p: { a: 1 } } };
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      text("t1", "one ", earlier),
      text("t1", "two", later),
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    const delta = joined.find(
      (chunk) => chunk.type === "text-delta"
    ) as unknown as { providerMetadata: { p: object } };
    expect(Object.keys(delta.providerMetadata.p)).toEqual(["a"]);
    const part = (message: UIMessage) =>
      message.parts.find((candidate) => candidate.type === "text") as {
        providerMetadata?: { p: object };
      };
    expect(
      Object.keys(part(await built(joined)).providerMetadata?.p ?? {})
    ).toEqual(Object.keys(part(await built(chunks)).providerMetadata?.p ?? {}));
  });

  it("does not join a delta that carries an unrecognized extra field, keeping order around it", () => {
    const extra = text("t1", "three ", { customField: 1 });
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      text("t1", "one "),
      text("t1", "two "),
      extra,
      text("t1", "four "),
      text("t1", "five"),
      { type: "text-end", id: "t1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.slice(2, 5)).toEqual([
      text("t1", "one two "),
      extra,
      text("t1", "four five")
    ]);
  });

  it("ends a run when the part or the kind of delta changes", async () => {
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "reasoning-start", id: "r1" },
      reasoning("r1", "a"),
      reasoning("r1", "b"),
      { type: "text-start", id: "t1" },
      { type: "text-start", id: "t2" },
      text("t1", "c"),
      text("t1", "d"),
      text("t2", "e"),
      reasoning("r1", "f"),
      text("t2", "g"),
      { type: "reasoning-end", id: "r1" },
      { type: "text-end", id: "t1" },
      { type: "text-end", id: "t2" },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.filter((chunk) => chunk.type.endsWith("-delta"))).toEqual([
      reasoning("r1", "ab"),
      text("t1", "cd"),
      text("t2", "e"),
      reasoning("r1", "f"),
      text("t2", "g")
    ]);
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("joins a run of one tool call's input deltas, and builds the same message", async () => {
    const input = (toolCallId: string, inputTextDelta: string) =>
      ({
        type: "tool-input-delta",
        toolCallId,
        inputTextDelta
      }) as UIMessageChunk;
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "w" },
      input("c1", '{"a":'),
      input("c1", '"b'),
      input("c1", 'c"}'),
      {
        type: "tool-input-available",
        toolCallId: "c1",
        toolName: "w",
        input: { a: "bc" }
      },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.filter((c) => c.type === "tool-input-delta")).toEqual([
      input("c1", '{"a":"bc"}')
    ]);
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("separates interleaved tool-input-delta runs for different tool calls", async () => {
    const input = (toolCallId: string, inputTextDelta: string) =>
      ({
        type: "tool-input-delta",
        toolCallId,
        inputTextDelta
      }) as UIMessageChunk;
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "w" },
      { type: "tool-input-start", toolCallId: "c2", toolName: "w" },
      input("c1", '{"x":'),
      input("c1", "1"),
      input("c2", '{"y":'),
      input("c2", "2}"),
      input("c1", "}"),
      {
        type: "tool-input-available",
        toolCallId: "c1",
        toolName: "w",
        input: { x: 1 }
      },
      {
        type: "tool-input-available",
        toolCallId: "c2",
        toolName: "w",
        input: { y: 2 }
      },
      { type: "finish" }
    ] as UIMessageChunk[];
    const joined = joinedDeltas(chunks);
    expect(joined.filter((c) => c.type === "tool-input-delta")).toEqual([
      input("c1", '{"x":1'),
      input("c2", '{"y":2}'),
      input("c1", "}")
    ]);
    expect(await built(joined)).toEqual(await built(chunks));
  });

  it("passes a list with no run through as it is", () => {
    const chunks = [
      { type: "start", messageId: "a1" },
      { type: "finish" }
    ] as UIMessageChunk[];
    expect(joinedDeltas(chunks)).toEqual(chunks);
  });
});
