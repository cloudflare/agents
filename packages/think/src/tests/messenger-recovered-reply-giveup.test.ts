import { describe, expect, it } from "vitest";
import {
  recoveredReplySink,
  type RecoveredReplyPost
} from "../messengers/recovered-reply";

const claim = { messengerId: "fake", threadId: "fake:dm", partialText: "" };

/** Give a recovered reply up with `kept` in its checkpoint; what was posted. */
async function givenUp(
  kept: Record<string, unknown>
): Promise<RecoveredReplyPost[]> {
  const posts: RecoveredReplyPost[] = [];
  const sink = recoveredReplySink(async () => async (input) => {
    posts.push(input);
    return { chunks: 1 };
  });
  await sink.onGiveUp?.(new Error("gave up"), claim, {
    get: <T>(key: string) => kept[key] as T | undefined
  });
  return posts;
}

describe("a recovered messenger reply that is given up", () => {
  it("tells the thread once when one of its posts was lost", async () => {
    expect(await givenUp({ lostPost: true })).toEqual([
      {
        messengerId: "fake",
        threadId: "fake:dm",
        outcome: "interrupted",
        partialPosted: true,
        chunk: 0,
        notice: true
      }
    ]);
  });

  it("posts nothing when the thread was told already", async () => {
    expect(await givenUp({ lostPost: true, toldOfLostPost: true })).toEqual([]);
  });

  it("posts nothing when no post was lost", async () => {
    expect(await givenUp({})).toEqual([]);
  });
});
