import { describe, expect, it } from "vitest";
import { turnTraceOf } from "../turn-trace";

describe("the turn a model call's spans describe", () => {
  it("carries the clear generation on a tab's turn", () => {
    expect(
      turnTraceOf({
        requestId: "r1",
        trigger: "ws-chat",
        channel: "web",
        continuation: false,
        generation: 3
      })
    ).toEqual({
      requestId: "r1",
      trigger: "ws-chat",
      admission: "queue",
      channel: "web",
      continuation: false,
      generation: 3
    });
  });

  it.each([
    "auto-continuation",
    "submission",
    "programmatic",
    "recovery-retry"
  ])("carries no generation on a %s turn", (trigger) => {
    expect(
      turnTraceOf({
        requestId: "r1",
        trigger,
        continuation: false,
        generation: 3
      })
    ).not.toHaveProperty("generation");
  });

  it("marks a recovered turn that takes up a cut-off reply as a continuation", () => {
    expect(
      turnTraceOf({
        requestId: "r1",
        trigger: "recovery-continue",
        continuation: false,
        generation: 0
      })
    ).toMatchObject({ requestId: "r1", continuation: true });
  });

  it("leaves a recovered turn that answers again as it is", () => {
    expect(
      turnTraceOf({
        requestId: "r1",
        trigger: "recovery-retry",
        continuation: false,
        generation: 0
      }).continuation
    ).toBe(false);
  });
});
