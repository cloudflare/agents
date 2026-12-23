import type { UIMessageChunk } from "ai";

/**
 * Join each run of one part's text, reasoning or tool input deltas into one delta.
 *
 * The AI SDK's `readUIMessageStream` copies the whole message for every
 * chunk it reads, so a reply fed to it a delta at a time costs the square
 * of its size. A caller that keeps only the last snapshot feeds it the
 * chunks through this: the message built is the same. A run is deltas of
 * one part and kind that carry the same fields beside their text (none,
 * or the same provider metadata, as a provider that marks every delta
 * sends); it ends at any other chunk and at a delta whose fields differ.
 *
 * @returns `push`, which returns the chunks to pass on for one more chunk
 *   (none while a run goes on), and `end`, the run still held.
 * @internal
 */
export function deltaJoiner(): {
  push(chunk: UIMessageChunk): UIMessageChunk[];
  end(): UIMessageChunk[];
} {
  let run:
    | {
        /** The field that holds the delta's text. */
        field: "delta" | "inputTextDelta";
        deltas: string[];
        /** What every delta of the run carries beside its text, as JSON. */
        rest: string;
        /** The run's last delta: the reader keeps the later fields. */
        last: UIMessageChunk;
      }
    | undefined;
  const end = (): UIMessageChunk[] => {
    if (!run) return [];
    // The last delta's fields, as the reader would hold them, with the
    // run's text.
    const joined = {
      ...run.last,
      [run.field]: run.deltas.join("")
    };
    run = undefined;
    return [joined as UIMessageChunk];
  };
  return {
    push(chunk) {
      const field =
        chunk.type === "text-delta" || chunk.type === "reasoning-delta"
          ? "delta"
          : chunk.type === "tool-input-delta"
            ? "inputTextDelta"
            : undefined;
      if (field) {
        const { [field]: delta, ...others } = chunk as unknown as Record<
          string,
          string
        >;
        let rest: string | undefined;
        try {
          rest = JSON.stringify(others);
        } catch {
          // Not plain data: passed on as it is, below.
        }
        if (rest !== undefined) {
          const before = run && run.rest !== rest ? end() : [];
          run ??= {
            field,
            deltas: [],
            rest,
            last: chunk
          };
          run.deltas.push(delta);
          run.last = chunk;
          return before;
        }
      }
      return [...end(), chunk];
    },
    end
  };
}

/** {@link deltaJoiner} over a whole list. @internal */
export function joinedDeltas(
  chunks: readonly UIMessageChunk[]
): UIMessageChunk[] {
  const joiner = deltaJoiner();
  return [...chunks.flatMap((chunk) => joiner.push(chunk)), ...joiner.end()];
}
