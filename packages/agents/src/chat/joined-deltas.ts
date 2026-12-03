import type { UIMessageChunk } from "ai";

/**
 * Join each run of one part's text or reasoning deltas into one delta.
 *
 * The AI SDK's `readUIMessageStream` copies the whole message for every
 * chunk it reads, so a reply fed to it a delta at a time costs the square
 * of its size. A caller that keeps only the last snapshot feeds it the
 * chunks through this: the message built is the same. A run ends at any
 * other chunk, at a delta of another part or kind, and at a delta that
 * carries anything but its text (provider metadata), which is passed on
 * as it is.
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
    | { type: "text-delta" | "reasoning-delta"; id: string; deltas: string[] }
    | undefined;
  const end = (): UIMessageChunk[] => {
    if (!run) return [];
    const joined = { type: run.type, id: run.id, delta: run.deltas.join("") };
    run = undefined;
    return [joined];
  };
  return {
    push(chunk) {
      if (
        (chunk.type === "text-delta" || chunk.type === "reasoning-delta") &&
        Object.keys(chunk).length === 3
      ) {
        const before =
          run && (run.type !== chunk.type || run.id !== chunk.id) ? end() : [];
        run ??= { type: chunk.type, id: chunk.id, deltas: [] };
        run.deltas.push(chunk.delta);
        return before;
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
