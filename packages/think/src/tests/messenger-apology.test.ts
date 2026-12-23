import { describe, expect, it } from "vitest";
import { postApology } from "../messengers/reply-task";

/**
 * A thread that records what happens, in order, and fails the posts
 * `failing` names. `spent` is the callback the apology is given.
 */
function thread(failing: Record<string, unknown>) {
  const seen: string[] = [];
  return {
    seen,
    spent: () => {
      seen.push("(spent)");
    },
    async post(message: string) {
      if (message in failing) {
        seen.push(`${message}: failed`);
        throw failing[message];
      }
      seen.push(message);
    }
  };
}

describe("the apology for an interrupted messenger reply", () => {
  it("is posted, and nothing else, when its post succeeds", async () => {
    const to = thread({});
    await postApology(to, "sorry", "error", to.spent);
    expect(to.seen).toEqual(["sorry"]);
  });

  it("is not sent again when its post fails: the thread gets the error text once", async () => {
    const to = thread({ sorry: new Error("HTTP 500") });
    await postApology(to, "sorry", "error", to.spent);
    expect(to.seen).toEqual(["sorry: failed", "(spent)", "error"]);
  });

  it("gives up quietly when the error text's post fails too", async () => {
    const to = thread({
      sorry: new Error("HTTP 500"),
      error: new Error("HTTP 500")
    });
    await expect(
      postApology(to, "sorry", "error", to.spent)
    ).resolves.toBeUndefined();
    expect(to.seen).toEqual(["sorry: failed", "(spent)", "error: failed"]);
  });

  it("throws the object's own reset on, so the recovery is tried again", async () => {
    const reset = new Error("Network connection lost.");
    const to = thread({ sorry: reset });
    await expect(postApology(to, "sorry", "error", to.spent)).rejects.toBe(
      reset
    );
    expect(to.seen).toEqual(["sorry: failed"]);
  });

  it("is marked spent before the error text is posted, so a reset there does not apologize twice", async () => {
    const reset = new Error("Network connection lost.");
    const to = thread({ sorry: new Error("HTTP 500"), error: reset });
    await expect(postApology(to, "sorry", "error", to.spent)).rejects.toBe(
      reset
    );
    expect(to.seen).toEqual(["sorry: failed", "(spent)", "error: failed"]);
  });
});
