import { describe, expect, it } from "vitest";
import { postApology } from "../messengers/reply-task";

/** A thread that records its posts and fails the ones `failing` names. */
function thread(failing: Record<string, unknown>) {
  const posts: string[] = [];
  return {
    posts,
    async post(message: string) {
      if (message in failing) throw failing[message];
      posts.push(message);
    }
  };
}

describe("the apology for an interrupted messenger reply", () => {
  it("is posted, and nothing else, when its post succeeds", async () => {
    const to = thread({});
    await postApology(to, "sorry", "error");
    expect(to.posts).toEqual(["sorry"]);
  });

  it("is not sent again when its post fails: the thread gets the error text once", async () => {
    const to = thread({ sorry: new Error("HTTP 500") });
    await postApology(to, "sorry", "error");
    expect(to.posts).toEqual(["error"]);
  });

  it("gives up quietly when the error text's post fails too", async () => {
    const to = thread({
      sorry: new Error("HTTP 500"),
      error: new Error("HTTP 500")
    });
    await expect(postApology(to, "sorry", "error")).resolves.toBeUndefined();
    expect(to.posts).toEqual([]);
  });

  it("throws the object's own reset on, so the recovery is tried again", async () => {
    const reset = new Error("Network connection lost.");
    const to = thread({ sorry: reset });
    await expect(postApology(to, "sorry", "error")).rejects.toBe(reset);
    expect(to.posts).toEqual([]);
  });
});
