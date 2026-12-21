import { describe, expect, it } from "vitest";
import { truncateResult } from "../browser/truncate";

function isWellFormed(text: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(
    text
  );
}

describe("browser truncateResult surrogate pairs", () => {
  it("keeps truncated strings well-formed", () => {
    const out = truncateResult("a" + "😀".repeat(20), { maxChars: 10 });
    expect(isWellFormed(out as string)).toBe(true);
  });

  it("keeps structurally shrunk strings well-formed", () => {
    for (let prefix = 0; prefix < 4; prefix++) {
      const out = truncateResult(
        { text: "a".repeat(prefix) + "😀".repeat(400) },
        { maxChars: 200 }
      );
      expect(isWellFormed(JSON.stringify(out))).toBe(true);
      expect(isWellFormed((out as { text: string }).text)).toBe(true);
    }
  });
});
