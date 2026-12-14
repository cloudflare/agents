import { describe, expect, it } from "vitest";
import { chunkCarriesContent } from "../recovery-codec";

describe("chunkCarriesContent", () => {
  it.each([
    "start",
    "start-step",
    "finish-step",
    "finish",
    "error",
    "abort",
    "message-metadata",
    undefined
  ])("is false for %s, which a failing provider also sends", (type) => {
    expect(chunkCarriesContent(type)).toBe(false);
  });

  it.each([
    "text-start",
    "text-delta",
    "reasoning-start",
    "tool-input-start",
    "tool-input-available",
    "tool-output-available",
    "file",
    "source-url",
    "data-progress"
  ])("is true for %s", (type) => {
    expect(chunkCarriesContent(type)).toBe(true);
  });
});
